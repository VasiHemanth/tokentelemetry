"""Regression tests for Codex rollout mirror filtering."""

import asyncio
import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.dirname(__file__))
import main  # noqa: E402


def _write_rollout(root: Path, session_id: str, events: list[dict]) -> None:
    path = root / "sessions" / "2026" / "08" / f"rollout-test-{session_id}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")


@pytest.mark.parametrize("compressed", [False, True])
def test_codex_detail_joins_rollouts_and_prefers_live_twins(tmp_path, monkeypatch, compressed):
    sid = "00000000-0000-4000-8000-000000000001"
    folder = tmp_path / "sessions"
    folder.mkdir()
    monkeypatch.setattr(main, "CODEX_DIR", tmp_path)
    earlier = folder / f"rollout-2026-07-01T10-00-00-{sid}.jsonl"
    later = folder / f"rollout-2026-07-01T10-01-00-{sid}.jsonl"
    call = {"type": "response_item", "payload": {"type": "function_call", "call_id": "a", "name": "read"}}
    result = {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "a", "output": "ok"}}

    later.write_text(json.dumps(result) + "\n", encoding="utf-8")
    line = json.dumps(call) + "\n"
    if compressed:
        compressor = pytest.importorskip("zstandard").ZstdCompressor()
        earlier.with_suffix(".jsonl.zst").write_bytes(compressor.compress(line.encode()))
        later.with_suffix(".jsonl.zst").write_bytes(compressor.compress(line.encode()))
    else:
        earlier.write_text(line, encoding="utf-8")

    for raw in (False, True):
        assert asyncio.run(main.get_session_detail(sid, "codex", raw=raw)) == [call, result]


def test_codex_detail_removes_event_msg_mirrors(tmp_path, monkeypatch):
    session_id = "duplicate-trace"
    events = [
        {
            "timestamp": "2026-08-07T10:00:00.000Z",
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "Fix the trace"}],
            },
        },
        {
            "timestamp": "2026-08-07T10:00:00.010Z",
            "type": "event_msg",
            "payload": {"type": "user_message", "message": "Fix the trace"},
        },
        {
            "timestamp": "2026-08-07T10:00:01.000Z",
            "type": "response_item",
            "payload": {
                "type": "reasoning",
                "summary": [{"type": "summary_text", "text": "Checking"}],
            },
        },
        {
            "timestamp": "2026-08-07T10:00:01.010Z",
            "type": "event_msg",
            "payload": {"type": "agent_reasoning", "text": "Checking"},
        },
        {
            "timestamp": "2026-08-07T10:00:02.000Z",
            "type": "event_msg",
            "payload": {"type": "agent_message", "message": "Done"},
        },
        {
            "timestamp": "2026-08-07T10:00:02.010Z",
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "Done"}],
            },
        },
    ]
    _write_rollout(tmp_path, session_id, events)
    monkeypatch.setattr(main, "CODEX_DIR", tmp_path)

    result = asyncio.run(main.get_session_detail(session_id, "codex"))

    assert [event["type"] for event in result] == [
        "response_item",
        "response_item",
        "response_item",
    ]


def test_codex_detail_keeps_event_only_records(tmp_path, monkeypatch):
    session_id = "legacy-trace"
    events = [
        {
            "timestamp": "2025-01-01T00:00:00Z",
            "type": "event_msg",
            "payload": {"type": "user_message", "message": "Legacy prompt"},
        },
        {
            "timestamp": "2025-01-01T00:00:01Z",
            "type": "event_msg",
            "payload": {"type": "agent_message", "message": "Legacy answer"},
        },
    ]
    _write_rollout(tmp_path, session_id, events)
    monkeypatch.setattr(main, "CODEX_DIR", tmp_path)

    result = asyncio.run(main.get_session_detail(session_id, "codex"))

    assert len(result) == 2


def test_codex_source_records_keep_mirrors_when_requested(tmp_path, monkeypatch):
    events = [
        {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Done"}]}},
        {"type": "event_msg", "payload": {"type": "agent_message", "message": "Done"}},
    ]
    _write_rollout(tmp_path, "source-records", events)
    monkeypatch.setattr(main, "CODEX_DIR", tmp_path)
    original = asyncio.run(main.get_session_detail("source-records", "codex", raw=True))
    canonical = asyncio.run(main.get_session_detail("source-records", "codex"))
    assert len(original) == 2
    assert len(canonical) == 1


def test_codex_detail_collapses_empty_and_streaming_reasoning_snapshots():
    events = [
        {
            "type": "response_item",
            "payload": {
                "type": "reasoning",
                "summary": [{"type": "summary_text", "text": "Planning"}],
            },
        },
        {
            "type": "event_msg",
            "payload": {"type": "agent_reasoning", "text": "Planning"},
        },
        {
            "type": "response_item",
            "payload": {
                "type": "reasoning",
                "summary": [{"type": "summary_text", "text": "Planning"}],
            },
        },
        {
            "type": "response_item",
            "payload": {
                "type": "reasoning",
                "summary": [{"type": "summary_text", "text": "Planning the fix"}],
            },
        },
        {
            "type": "response_item",
            "payload": {"type": "reasoning", "summary": []},
        },
    ]

    result = main._canonicalize_codex_trace(events)

    assert len(result) == 1
    assert result[0]["payload"]["summary"][0]["text"] == "Planning the fix"
