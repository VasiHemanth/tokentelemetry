import sqlite3

import pytest

from recall_index import VectorStore


def put(store, project, doc_id, vector, *, kind="session", lock="model"):
    doc = {"doc_id": doc_id, "type": kind, "agent": "codex"}
    fingerprint = repr(vector)
    hash_id = f"{doc_id}:{fingerprint}"
    store.put_document(project, doc, lock, len(vector), fingerprint,
                       [0], [hash_id], {hash_id: vector})


def search(store, *, project="/project", lock="model", types=None, doc_ids=None):
    return store.search_project(project, lock, [1, 0], 2, types=types, doc_ids=doc_ids)


def test_vec0_builds_from_existing_blobs_and_honors_filters(tmp_path):
    pytest.importorskip("apsw")
    pytest.importorskip("sqlite_vec")
    path = tmp_path / "recall.db"
    baseline = VectorStore(path, vec0=False)
    put(baseline, "/project", "session", [0.6, 0.8])
    put(baseline, "/project", "note", [1, 0], kind="markdown")
    put(baseline, "/other", "private", [1, 0])

    accelerated = VectorStore(path, vec0=True)
    expected = search(baseline)
    actual = search(accelerated)
    assert accelerated.last_search_engine == "vec0"
    assert [row[:2] for row in actual] == [row[:2] for row in expected]
    assert [row[2] for row in actual] == pytest.approx([row[2] for row in expected])
    assert [row[0] for row in search(accelerated, types=["session"])] == ["session"]
    assert accelerated.last_search_engine == "vec0"
    assert [row[0] for row in search(accelerated, doc_ids={"note", "private"})] == ["note"]
    assert accelerated.last_search_engine == "sqlite-vec"


def test_vec0_indexes_edits_and_removals_from_a_plain_sqlite_connection(tmp_path):
    pytest.importorskip("apsw")
    pytest.importorskip("sqlite_vec")
    path = tmp_path / "recall.db"
    baseline = VectorStore(path, vec0=False)
    accelerated = VectorStore(path, vec0=True)
    put(baseline, "/project", "old", [1, 0])
    put(baseline, "/project", "edited", [0, 1])
    assert search(accelerated)[0][0] == "old"
    assert accelerated.last_search_engine == "vec0"

    baseline.remove_documents("/project", ["old"])
    put(baseline, "/project", "edited", [1, 0])
    assert search(accelerated) == [("edited", 0, 1.0)]
    assert accelerated.last_search_engine == "vec0"

    reopened = VectorStore(path, vec0=True)
    assert search(reopened) == [("edited", 0, 1.0)]
    assert reopened.last_search_engine == "vec0"
    baseline.drop_project("/project")
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT count(*) FROM recall_vec0_projects").fetchone() == (0,)
    assert search(reopened) == []


def test_vec0_rebuilds_after_a_model_dimension_change(tmp_path):
    pytest.importorskip("apsw")
    pytest.importorskip("sqlite_vec")
    store = VectorStore(tmp_path / "recall.db", vec0=True)
    put(store, "/project", "before", [1, 0])
    assert search(store) == [("before", 0, 1.0)]
    store.reset_project("/project", {"lock_id": "new", "dims": 3})
    put(store, "/project", "after", [1, 0, 0], lock="new")
    assert store.search_project("/project", "new", [1, 0, 0], 3) == [("after", 0, 1.0)]
    assert store.last_search_engine == "vec0"


def test_vec0_preserves_portable_results_for_zero_vectors(tmp_path):
    pytest.importorskip("apsw")
    pytest.importorskip("sqlite_vec")
    store = VectorStore(tmp_path / "recall.db", vec0=True)
    put(store, "/project", "zero", [0, 0])
    assert search(store) == [("zero", 0, 0.0)]
    assert store.last_search_engine == "sqlite"


def test_vec0_failure_keeps_exact_sqlite_search_usable(tmp_path, monkeypatch):
    from recall_vec0 import Vec0Search, Vec0Unavailable

    def missing(*args, **kwargs):
        raise Vec0Unavailable("fixture failure")

    monkeypatch.setattr(Vec0Search, "search", missing)
    store = VectorStore(tmp_path / "recall.db", vec0=True)
    put(store, "/project", "session", [1, 0])
    assert search(store) == [("session", 0, 1.0)]
    assert store.last_search_engine == "sqlite"
