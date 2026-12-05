"""Optional exact-search accelerator for the authoritative Recall BLOB store."""
from __future__ import annotations

import hashlib
import math
from array import array
from contextlib import contextmanager
from pathlib import Path


class Vec0Unavailable(RuntimeError):
    """The portable vector search can serve this request instead."""


class Vec0Search:
    def __init__(self, path: Path):
        self.path = path
        self._schema_ready = False

    @staticmethod
    def _table(project):
        return "_recall_vec0_" + hashlib.sha256(project.encode()).hexdigest()[:32]

    @contextmanager
    def _connection(self):
        try:
            import apsw
            import sqlite_vec
        except (ImportError, OSError) as exc:
            raise Vec0Unavailable("the optional sqlite-vec and APSW packages are required") from exc
        conn = None
        try:
            conn = apsw.Connection(str(self.path), flags=apsw.SQLITE_OPEN_READWRITE)
            conn.set_busy_timeout(250)
            conn.enable_load_extension(True)
            try:
                sqlite_vec.load(conn)
            finally:
                conn.enable_load_extension(False)
            yield conn
        except (apsw.Error, OSError) as exc:
            raise Vec0Unavailable("the vec0 index could not be used") from exc
        finally:
            if conn is not None:
                conn.close()

    def available(self):
        try:
            with self._connection():
                return True
        except Vec0Unavailable:
            return False

    def clear(self):
        """Drop only the derived tables, then attempt to return free pages to disk."""
        with self._connection() as conn:
            import apsw

            if not conn.execute(
                "SELECT 1 FROM sqlite_master WHERE name='recall_vec0_projects'"
            ).fetchone():
                return True
            with conn:
                projects = conn.execute("SELECT project_key FROM recall_vec0_projects").fetchall()
                for project, in projects:
                    conn.execute(f"DROP TABLE IF EXISTS {self._table(project)}")
                conn.execute("DELETE FROM recall_vec0_projects")
                conn.execute("DELETE FROM recall_vec0_dirty")
            try:
                conn.execute("VACUUM")
                busy, _, _ = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                return not busy
            except (OSError, apsw.Error):
                return False

    def search(self, project, lock_id, query, dim, k, allowed=None, types=None):
        if len(allowed or ()) > 8_000:
            raise Vec0Unavailable("too many document filters")
        if not all(math.isfinite(value) for value in query) or not any(query):
            raise Vec0Unavailable("cosine distance requires a finite nonzero query")
        vector = array("f", query).tobytes()
        table = self._table(project)
        with self._connection() as conn:
            if allowed is not None:
                return self._rank_filtered(conn, project, lock_id, dim, vector, k, allowed)
            if not self._schema_ready:
                self._ensure_schema(conn)
                self._schema_ready = True
            active = (lock_id, dim)

            # Most searches only need a consistent read snapshot. When a scan
            # changed docs, recheck and refresh under a write transaction.
            with conn:
                if self._ready(conn, table, project, active):
                    return self._rank(conn, table, vector, k, types)
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._refresh(conn, table, project, lock_id, dim)
                rows = self._rank(conn, table, vector, k, types)
                conn.execute("COMMIT")
                return rows
            except BaseException:
                if not conn.get_autocommit():
                    conn.execute("ROLLBACK")
                raise

    def discard_deleted(self, project):
        """Remove cached embeddings for deleted docs, even if ranking is disabled."""
        table = self._table(project)
        with self._connection() as conn, conn:
            if self._active(conn, project) is None:
                return
            if conn.execute("SELECT 1 FROM documents WHERE project_key=? LIMIT 1", (project,)).fetchone() is None:
                conn.execute(f"DROP TABLE IF EXISTS {table}")
                conn.execute("DELETE FROM recall_vec0_projects WHERE project_key=?", (project,))
                conn.execute("DELETE FROM recall_vec0_dirty WHERE project_key=?", (project,))
                return
            pending = conn.execute("""
                SELECT doc_id FROM recall_vec0_dirty q WHERE project_key=?
                AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.project_key=q.project_key AND d.doc_id=q.doc_id)
            """, (project,)).fetchall()
            for ids, placeholders in self._doc_batches(pending):
                conn.execute(f"DELETE FROM {table} WHERE doc_id IN ({placeholders})", ids)
                conn.execute(f"DELETE FROM recall_vec0_dirty WHERE project_key=? AND doc_id IN ({placeholders})",
                             (project, *ids))

    @staticmethod
    def _doc_batches(pending):
        for offset in range(0, len(pending), 256):
            ids = tuple(row[0] for row in pending[offset:offset + 256])
            yield ids, ",".join("?" for _ in ids)

    @staticmethod
    def _ensure_schema(conn):
        # Ordinary triggers also run when a user switches back to stdlib
        # sqlite3. They record changes without loading or writing a vec0 table.
        with conn:
            conn.execute("""CREATE TABLE IF NOT EXISTS recall_vec0_projects (
                project_key TEXT PRIMARY KEY, lock_id TEXT NOT NULL, dim INTEGER NOT NULL
            )""")
            conn.execute("""CREATE TABLE IF NOT EXISTS recall_vec0_dirty (
                project_key TEXT, doc_id TEXT, PRIMARY KEY (project_key, doc_id)
            )""")
            for action, row in (("INSERT", "new"), ("DELETE", "old")):
                conn.execute(f"""
                    CREATE TRIGGER IF NOT EXISTS recall_vec0_doc_chunks_{action.lower()}
                    AFTER {action} ON doc_chunks BEGIN
                        INSERT INTO recall_vec0_dirty (project_key, doc_id)
                        SELECT {row}.project_key, {row}.doc_id
                        WHERE EXISTS (
                            SELECT 1 FROM recall_vec0_projects WHERE project_key = {row}.project_key
                        )
                        ON CONFLICT(project_key, doc_id) DO NOTHING;
                    END
                """)

    @staticmethod
    def _active(conn, project):
        return conn.execute(
            "SELECT lock_id, dim FROM recall_vec0_projects WHERE project_key=?", (project,)
        ).fetchone()

    @staticmethod
    def _current_table(conn, table):
        return conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name=? AND instr(sql, 'doc_type text') > 0", (table,)
        ).fetchone() is not None

    @classmethod
    def _ready(cls, conn, table, project, active):
        return cls._active(conn, project) == active and cls._current_table(conn, table) and conn.execute(
            "SELECT 1 FROM recall_vec0_dirty WHERE project_key=? LIMIT 1", (project,)
        ).fetchone() is None

    @staticmethod
    def _insert(conn, table, project, lock_id, dim, filter_sql="", doc_ids=()):
        conn.execute(f"""
            INSERT INTO {table} (embedding, doc_id, chunk_idx, doc_type)
            SELECT CASE WHEN vec_distance_cosine(v.vec, v.vec) IS NULL THEN X'' ELSE v.vec END,
                   c.doc_id, c.idx, COALESCE(d.type, '')
            FROM doc_chunks c
            JOIN chunk_vectors v ON v.lock_id=c.lock_id AND v.chunk_hash=c.chunk_hash
            JOIN documents d ON d.project_key=c.project_key AND d.doc_id=c.doc_id
            WHERE c.project_key=? AND c.lock_id=? AND v.dim=? {filter_sql}
        """, (project, lock_id, dim, *doc_ids))

    @classmethod
    def _refresh(cls, conn, table, project, lock_id, dim):
        if cls._active(conn, project) != (lock_id, dim) or not cls._current_table(conn, table):
            conn.execute(f"DROP TABLE IF EXISTS {table}")
            conn.execute(f"""CREATE VIRTUAL TABLE {table} USING vec0(
                embedding float[{int(dim)}] distance_metric=cosine,
                doc_id text,
                doc_type text,
                +chunk_idx integer
            )""")
            cls._insert(conn, table, project, lock_id, dim)
            conn.execute(
                "INSERT OR REPLACE INTO recall_vec0_projects VALUES (?,?,?)",
                (project, lock_id, dim),
            )
        else:
            pending = conn.execute(
                "SELECT doc_id FROM recall_vec0_dirty WHERE project_key=?", (project,)
            ).fetchall()
            for ids, placeholders in cls._doc_batches(pending):
                conn.execute(f"DELETE FROM {table} WHERE doc_id IN ({placeholders})", ids)
                cls._insert(conn, table, project, lock_id, dim,
                            f"AND c.doc_id IN ({placeholders})", ids)
        conn.execute("DELETE FROM recall_vec0_dirty WHERE project_key=?", (project,))

    @staticmethod
    def _rank(conn, table, vector, k, types):
        doc_types = tuple(sorted(types or ()))
        clause = ""
        if doc_types:
            placeholders = ",".join("?" for _ in doc_types)
            clause = f"AND doc_type IN ({placeholders})"
        return [(doc_id, idx, 1 - distance) for doc_id, idx, distance in conn.execute(
            f"""SELECT doc_id, chunk_idx, distance FROM {table}
                WHERE embedding MATCH ? AND k=? {clause} ORDER BY distance""",
            (vector, k, *doc_types),
        )]

    @staticmethod
    def _rank_filtered(conn, project, lock_id, dim, vector, k, allowed):
        # For selected documents, seek directly into doc_chunks by its
        # primary key. This avoids testing a text allowlist on every vec0 row.
        ids = tuple(sorted(allowed))
        placeholders = ",".join("?" for _ in ids)
        rows = conn.execute(f"""
            SELECT c.doc_id, c.idx, 1 - vec_distance_cosine(v.vec, ?) AS score
            FROM doc_chunks c
            JOIN chunk_vectors v ON v.lock_id=c.lock_id AND v.chunk_hash=c.chunk_hash
            WHERE c.project_key=? AND c.lock_id=? AND v.dim=? AND c.doc_id IN ({placeholders})
            ORDER BY score IS NOT NULL, score DESC, c.doc_id, c.idx
            LIMIT ?
        """, (vector, project, lock_id, dim, *ids, k)).fetchall()
        if rows and rows[0][2] is None:
            raise Vec0Unavailable("cosine distance requires finite nonzero embeddings")
        return rows
