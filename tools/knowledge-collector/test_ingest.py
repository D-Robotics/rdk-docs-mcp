#!/usr/bin/env python3
"""Tests for the knowledge collector.

Hermetic by default: builds an old-schema database fixture (rows that predate
the structured columns, including duplicate titles for the identity/dedupe
tests) and a temporary token store in a temp dir, boots the real handlers on
ephemeral loopback ports, and exercises the write/read surface end to end.
Nothing under /tmp is read unless SNAPSHOT / TOKENS are set explicitly, so the
suite runs offline and leaves no state behind.

Run:
  python3 test_ingest.py
  python3.12 test_ingest.py
  SNAPSHOT=/tmp/knowledge-snapshot.db TOKENS=/tmp/read-tokens.json python3 test_ingest.py
"""
from __future__ import annotations

import hashlib
import http.client
import json
import os
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

TEST_TOKEN = "test-token-for-the-suite"
SNAPSHOT = os.environ.get("SNAPSHOT", "")
TOKENS = os.environ.get("TOKENS", "")
GAP_FIXTURE = os.path.normpath(os.path.join(HERE, "..", "..", "mcp", "src", "fixtures", "knowledge-gap-cases.json"))

INSTALL_A = "11111111-2222-3333-4444-555555555555"
INSTALL_B = "99999999-8888-7777-6666-555555555555"
INSTALL_C = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

SIX_SECTIONS = (
    "## 决策与判定顺序\n\n先看 A。\n\n"
    "## 命令与期望输出\n\n```sh\nprobe\n```\n\n期望输出 OK。\n\n"
    "## 误判反例\n\n无。\n\n"
    "## 理由与注意\n\n无。\n\n"
    "## 兜底与局限\n\n无。\n\n"
    "## 故障速查\n\n不适用：没有失败路径。"
)

# -- the built-in legacy fixture ------------------------------------------------
# Exactly the schema the collector had before the structured-payload release
# (and before revisions/received_ts): no structured columns at all. The rows are
# real-looking documents, including:
#   a,b  -> same (install_id, title), b newer; dedupe keeps b
#   c    -> received in UTC (+0000), so timezone handling in `since` is exercised
#   d,e  -> same (install_id, title) received in the same second; rowid breaks the tie
#   f    -> a different install, newest of the old rows
LEGACY_COLUMNS = (
    "id", "idempotency_key", "install_id", "received_at", "server_version", "kind",
    "title", "status", "doc_date", "tags", "source", "body", "attachments",
    "content_hash", "payload_bytes",
)


def _legacy_row(ident, key, install, received_at, title, body, day, server_version="0.5.3"):
    return (
        ident,
        key,
        install,
        received_at,
        server_version,
        "method",
        title,
        "verified",
        day,
        json.dumps(["legacy"], ensure_ascii=False),
        "session",
        body,
        "[]",
        hashlib.sha256(body.encode("utf-8")).hexdigest(),
        len(body.encode("utf-8")),
    )


LEGACY_ROWS = [
    _legacy_row("a" * 32, "1" * 64, INSTALL_A, "2026-12-01T10:00:00+0800", "旧文档甲",
                "## 现象\n\n旧正文（会被更新的同题行取代）。\n", "2026-12-01"),
    _legacy_row("b" * 32, "2" * 64, INSTALL_A, "2026-12-02T10:00:00+0800", "旧文档甲",
                "## 现象\n\n更新后的旧正文，没有六节。\n", "2026-12-02"),
    _legacy_row("c" * 32, "3" * 64, INSTALL_B, "2026-12-03T00:00:00+0000", "旧文档乙",
                "## 结论\n\n旧版结构化前的正文。\n", "2026-12-03"),
    _legacy_row("d" * 32, "4" * 64, INSTALL_A, "2026-12-04T10:00:00+0800", "同秒重复",
                "同一秒里的旧行。\n", "2026-12-04"),
    _legacy_row("e" * 32, "5" * 64, INSTALL_A, "2026-12-04T10:00:00+0800", "同秒重复",
                "同一秒里的新行（rowid 更大）。\n", "2026-12-04"),
    _legacy_row("f" * 32, "6" * 64, INSTALL_B, "2026-12-05T00:00:00+0800", "旧文档丙",
                "## 现象\n\n十二月五日的旧文档。\n", "2026-12-05"),
]

# Epoch seconds for the fixture's receipt times and `since` arguments.
TS_B = 1796176800  # 2026-12-02T10:00:00+0800
TS_C = 1796256000  # 2026-12-03T00:00:00+0000 == 2026-12-03T08:00:00+0800
TS_E = 1796349600  # 2026-12-04T10:00:00+0800
TS_F = 1796400000  # 2026-12-05T00:00:00+0800


def build_legacy_fixture(path, rows=None):
    conn = sqlite3.connect(path)
    conn.execute(
        """CREATE TABLE documents (
            id TEXT PRIMARY KEY,
            idempotency_key TEXT UNIQUE NOT NULL,
            install_id TEXT NOT NULL,
            received_at TEXT NOT NULL,
            server_version TEXT,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            status TEXT NOT NULL,
            doc_date TEXT,
            tags TEXT NOT NULL,
            source TEXT,
            body TEXT NOT NULL,
            attachments TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            payload_bytes INTEGER NOT NULL
        )"""
    )
    for row in rows if rows is not None else LEGACY_ROWS:
        conn.execute(
            f"INSERT INTO documents ({', '.join(LEGACY_COLUMNS)}) VALUES ({', '.join('?' * len(LEGACY_COLUMNS))})",
            row,
        )
    conn.commit()
    conn.close()


def serve(handler):
    """A server whose socket is free for the next test class to bind."""
    from http.server import ThreadingHTTPServer

    class Reusable(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    return Reusable(("127.0.0.1", 0), handler)


class CollectorCase(unittest.TestCase):
    """Boots the real handlers on ephemeral ports against a fresh fixture."""

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="collector-test-")
        cls.db = os.path.join(cls.dir, "knowledge.db")
        cls.external_fixture = bool(SNAPSHOT and os.path.exists(SNAPSHOT))
        if cls.external_fixture:
            shutil.copy(SNAPSHOT, cls.db)
        else:
            build_legacy_fixture(cls.db)

        tokens = {}
        if TOKENS and os.path.exists(TOKENS):
            with open(TOKENS, encoding="utf-8") as handle:
                tokens = json.load(handle).get("tokens", {})
        tokens[hashlib.sha256(TEST_TOKEN.encode("utf-8")).hexdigest()] = {"label": "test", "created": "now"}
        cls.tokens = os.path.join(cls.dir, "read-tokens.json")
        with open(cls.tokens, "w", encoding="utf-8") as handle:
            json.dump({"schema": 1, "tokens": tokens}, handle)

        os.environ["DDC_KNOWLEDGE_DIR"] = cls.dir
        os.environ["DDC_KNOWLEDGE_READ_TOKENS"] = cls.tokens
        os.environ["DDC_KNOWLEDGE_INGEST_PORT"] = "0"
        os.environ["DDC_KNOWLEDGE_ADMIN_PORT"] = "0"
        import ingest

        # Rebind the module-level paths to this sandbox before it opens anything.
        ingest.DATA_DIR = cls.dir
        ingest.DB_PATH = cls.db
        ingest.READ_TOKENS_PATH = cls.tokens
        ingest.RATE_LIMIT_PER_WINDOW = 10_000
        with ingest._rate_lock:
            ingest._rate_hits.clear()
        cls.ingest = ingest

        # Remember what the fixture held, before the migration touches it.
        raw = sqlite3.connect(cls.db)
        raw.row_factory = sqlite3.Row
        cls.columns_before = {row["name"] for row in raw.execute("PRAGMA table_info(documents)")}
        cls.snapshot_rows = raw.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
        raw.close()

        # The real upgrade path: migrate, collapse the duplicates an older
        # collector left behind, then migrate again so the identity index exists.
        ingest.init_db()
        cls.deduped = ingest.dedupe_documents()
        ingest.init_db()

        after = sqlite3.connect(cls.db)
        after.row_factory = sqlite3.Row
        cls.total_before = after.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
        cls.legacy_ids = [
            row["id"]
            for row in after.execute("SELECT id FROM documents WHERE structured = 0 ORDER BY rowid LIMIT 3")
        ]
        after.close()

        cls.ingest_server = serve(ingest.IngestHandler)
        cls.admin_server = serve(ingest.AdminHandler)
        cls.ingest_port = cls.ingest_server.server_address[1]
        cls.admin_port = cls.admin_server.server_address[1]
        for server in (cls.ingest_server, cls.admin_server):
            threading.Thread(target=server.serve_forever, daemon=True).start()
        time.sleep(0.05)

    @classmethod
    def tearDownClass(cls):
        for server in (cls.ingest_server, cls.admin_server):
            server.shutdown()
            server.server_close()
        shutil.rmtree(cls.dir, ignore_errors=True)

    # -- HTTP helpers -----------------------------------------------------
    def post(self, payload, idempotency_key=None, content_hash=None, body_bytes=None):
        body = body_bytes if body_bytes is not None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        key = (
            idempotency_key
            if idempotency_key is not None
            else hashlib.sha256(body + str(time.time_ns()).encode()).hexdigest()
        )
        digest = content_hash if content_hash is not None else hashlib.sha256(body).hexdigest()
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.ingest_port}/v1/documents",
            data=body,
            method="POST",
            headers={"Content-Type": "application/json", "Idempotency-Key": key, "X-Content-SHA256": digest},
        )
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode("utf-8"))

    def get(self, path, token=TEST_TOKEN, params=None):
        url = f"http://127.0.0.1:{self.admin_port}{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        request = urllib.request.Request(url)
        if token:
            request.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode("utf-8"))

    def document(self, **overrides):
        base = {
            "schema": 1,
            "install_id": INSTALL_A,
            "server_version": "0.5.4",
            "captured_at": "2026-12-13T02:00:00.000Z",
            "kind": "method",
            "title": f"测试文档-{self._testMethodName}",
            "status": "verified",
            "date": "2026-12-13",
            "tags": ["x5", "camera"],
            "body": "## 结论\n\n采集侧带宽不足。",
            "attachments": [],
        }
        base.update(overrides)
        return base

    def fetch(self, document_id):
        status, payload = self.get(f"/admin/documents/{document_id}")
        self.assertEqual(status, 200, payload)
        return payload

    def row(self, document_id):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        try:
            return conn.execute("SELECT * FROM documents WHERE id = ?", (document_id,)).fetchone()
        finally:
            conn.close()

    def titles(self, payload):
        return [document["title"] for document in payload["documents"]]

    def insert_row(self, conn, **overrides):
        """Insert a row shaped like the current schema, from an existing template."""
        template = conn.execute("SELECT * FROM documents LIMIT 1").fetchone()
        if template is None:
            raise AssertionError("no template row to copy")
        row = dict(template)
        row.update(overrides)
        columns = list(row.keys())
        conn.execute(
            f"INSERT INTO documents ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
            [row[column] for column in columns],
        )
        return row


class TestMigration(CollectorCase):
    def test_all_existing_rows_survive_dedupe_as_distinct_snapshots(self):
        if self.external_fixture:
            self.skipTest("requires the built-in pre-receipt schema")
        self.ingest.init_db()
        with self.ingest.connect() as conn:
            receipts = conn.execute("SELECT * FROM document_receipts ORDER BY idempotency_key").fetchall()
        self.assertEqual(len(receipts), len(LEGACY_ROWS))
        for receipt, original in zip(receipts, LEGACY_ROWS):
            snapshot = json.loads(receipt["legacy_snapshot"])
            self.assertEqual(tuple(snapshot[column] for column in LEGACY_COLUMNS), original)
            self.assertIsNone(receipt["raw_body"])
            for column in ("idempotency_key", "received_ts", "content_hash"):
                self.assertEqual(receipt[column], snapshot[column])
            self.assertEqual(receipt["document_id"], snapshot["id"])
        # Even the superseded row's key stays reserved after deduplication.
        self.assertIsNone(self.row("a" * 32))
        status, conflict = self.post(self.document(), idempotency_key="1" * 64)
        self.assertEqual(status, 409)
        self.assertEqual(conflict["id"], "a" * 32)

    def test_columns_are_added_to_an_existing_database(self):
        expected = {name for name, _decl in self.ingest.STRUCTURED_COLUMNS}
        if not self.external_fixture:
            self.assertEqual(expected & self.columns_before, set(), "the fixture must predate the added columns")
        conn = sqlite3.connect(self.db)
        now = {row[1] for row in conn.execute("PRAGMA table_info(documents)")}
        conn.close()
        self.assertTrue(expected <= now, f"missing columns: {expected - now}")
        for name in ("tier", "body_gaps", "client_gaps", "captured_at", "received_ts", "revisions"):
            self.assertIn(name, now)

    def test_existing_documents_are_untouched_and_read_as_unstructured(self):
        if not self.legacy_ids:
            self.skipTest("the fixture has no legacy row")
        payload = self.fetch(self.legacy_ids[0])
        self.assertEqual(payload["structured"], 0)
        self.assertIsNone(payload["conclusion"])
        self.assertIsNone(payload["environment"])
        self.assertIsNone(payload["steps"])
        self.assertIsNone(payload["tier"])
        self.assertIsNone(payload["body_gaps"])
        self.assertIsNone(payload["client_gaps"])
        self.assertEqual(payload["revisions"], 1)
        self.assertIsInstance(payload["received_ts"], int)
        self.assertTrue(payload["body"])
        # The gap verdict is filled by --backfill-gaps, not by the migration; an
        # external snapshot may already have been backfilled.
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        stored = conn.execute("SELECT gaps, gap_count FROM documents WHERE id = ?", (self.legacy_ids[0],)).fetchone()
        conn.close()
        if stored["gap_count"] is None:
            self.assertIsNone(payload["gaps"], "the gap verdict is filled by --backfill-gaps, not by the migration")
        else:
            self.assertEqual(len(payload["gaps"]), stored["gap_count"])

    def test_received_ts_is_backfilled_from_received_at(self):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        rows = {row["id"]: row for row in conn.execute("SELECT id, received_at, received_ts FROM documents")}
        conn.close()
        self.assertTrue(all(row["received_ts"] is not None for row in rows.values()), "every row needs received_ts")
        if self.external_fixture:
            return
        self.assertEqual(rows["b" * 32]["received_ts"], TS_B)
        self.assertEqual(rows["c" * 32]["received_ts"], TS_C)
        self.assertEqual(rows["e" * 32]["received_ts"], TS_E)
        self.assertEqual(rows["f" * 32]["received_ts"], TS_F)

    def test_init_db_is_idempotent(self):
        self.ingest.init_db()
        self.ingest.init_db()
        conn = sqlite3.connect(self.db)
        count = conn.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
        null_ts = conn.execute("SELECT COUNT(*) FROM documents WHERE received_ts IS NULL").fetchone()[0]
        conn.close()
        self.assertEqual(count, self.total_before)
        self.assertEqual(null_ts, 0)


class TestWrite(CollectorCase):
    def test_stores_every_structured_field(self):
        status, payload = self.post(self.document(
            title="结构化字段的写入与回读",
            body=SIX_SECTIONS,
            tier="full",
            body_gaps=2,
            conclusion="采集侧 CSI 带宽不足，不是推理侧。",
            environment=["RDK S600", "Ubuntu 24.04"],
            conditions="1080p30 输入",
            steps=["v4l2-ctl --stream-mmap --stream-count=30"],
            evidence="/data/logs/camera.log 里 18fps。",
            pitfalls=["先插相机再上电会枚举失败"],
            verified_scope="采集侧已实测，推理侧未验证。",
            record_paths=["CAPTURE.md"],
            status_downgraded={"from": "verified", "to": "unverified", "reason": "no_evidence"},
            gaps=[{"key": "steps", "label": "步骤"}],
        ))
        self.assertEqual(status, 202, payload)
        full = self.fetch(payload["id"])
        self.assertEqual(full["conclusion"], "采集侧 CSI 带宽不足，不是推理侧。")
        self.assertEqual(full["environment"], ["RDK S600", "Ubuntu 24.04"])
        self.assertEqual(full["conditions"], "1080p30 输入")
        self.assertEqual(full["steps"], ["v4l2-ctl --stream-mmap --stream-count=30"])
        self.assertEqual(full["evidence"], "/data/logs/camera.log 里 18fps。")
        self.assertEqual(full["pitfalls"], ["先插相机再上电会枚举失败"])
        self.assertEqual(full["verified_scope"], "采集侧已实测，推理侧未验证。")
        self.assertEqual(full["record_paths"], ["CAPTURE.md"])
        self.assertEqual(full["status_downgraded"], {"from": "verified", "to": "unverified", "reason": "no_evidence"})
        self.assertEqual(full["tier"], "full")
        self.assertEqual(full["body_gaps"], 2)
        self.assertEqual(full["captured_at"], "2026-12-13T02:00:00.000Z")
        # The writer's own gaps list is stored beside the server's verdict.
        self.assertEqual(full["client_gaps"], [{"key": "steps", "label": "步骤"}])
        self.assertEqual(full["gaps"], [])
        self.assertEqual(full["gap_count"], 0)
        self.assertEqual(full["structured"], 1)
        self.assertEqual(full["revisions"], 1)
        self.assertIsInstance(full["received_ts"], int)

    def test_a_document_without_the_new_fields_still_stores(self):
        payload = self.document(title="旧客户端发来的文档", body="只有正文的一段话。")
        del payload["captured_at"]
        status, accepted = self.post(payload)
        self.assertEqual(status, 202, accepted)
        full = self.fetch(accepted["id"])
        self.assertEqual(full["structured"], 0)
        self.assertIsNone(full["conclusion"])
        self.assertIsNone(full["tier"])
        self.assertIsNone(full["body_gaps"])
        self.assertIsNone(full["client_gaps"])
        self.assertIsNone(full["captured_at"])
        self.assertEqual(full["body"], "只有正文的一段话。")
        # Legacy rule: no tier, body present -> the two fields and six sections.
        keys = [gap["key"] for gap in full["gaps"]]
        self.assertEqual(keys[:2], ["verified_scope", "record_paths"])
        self.assertEqual(len(keys), 8)

    def test_idempotency_still_wins(self):
        payload = self.document(title="幂等的一篇")
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        key = hashlib.sha256(body).hexdigest()
        first = self.post(payload, idempotency_key=key)
        second = self.post(payload, idempotency_key=key)
        self.assertEqual(first[0], 202)
        self.assertEqual(second[0], 202)
        self.assertTrue(second[1]["duplicate"])
        self.assertFalse(second[1]["revision"])
        self.assertEqual(first[1]["id"], second[1]["id"])

    def test_same_key_different_payload_is_a_conflict(self):
        key = "c" * 64
        first = self.post(self.document(title="冲突的一篇", body="第一版正文。"), idempotency_key=key)
        self.assertEqual(first[0], 202, first)
        second_payload = self.document(title="冲突的一篇", body="第二版正文，内容不同。")
        second = self.post(second_payload, idempotency_key=key)
        self.assertEqual(second[0], 409, second)
        self.assertEqual(second[1]["error"], "idempotency_conflict")
        self.assertEqual(second[1]["id"], first[1]["id"])
        row = self.row(first[1]["id"])
        self.assertEqual(row["body"], "第一版正文。")
        self.assertEqual(row["revisions"], 1)

    def test_content_hash_must_match_the_body(self):
        payload = self.document(title="哈希不匹配的一篇")
        key = "b" * 64
        status, result = self.post(payload, idempotency_key=key, content_hash="b" * 64)
        self.assertEqual(status, 400, result)
        self.assertEqual(result["error"], "content_hash_mismatch")
        self.assertEqual(self.rows_for_title("哈希不匹配的一篇"), [])
        with self.ingest.connect() as conn:
            self.assertIsNone(conn.execute(
                "SELECT 1 FROM document_receipts WHERE idempotency_key = ?", (key,)
            ).fetchone())

    def test_missing_or_malformed_headers_are_rejected(self):
        payload = self.document(title="缺少请求头的一篇")
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        key = hashlib.sha256(body).hexdigest()

        def attempt(headers):
            request = urllib.request.Request(
                f"http://127.0.0.1:{self.ingest_port}/v1/documents",
                data=body,
                method="POST",
                headers={"Content-Type": "application/json", **headers},
            )
            try:
                with urllib.request.urlopen(request, timeout=10) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as error:
                return error.code, json.loads(error.read())

        status, result = attempt({})
        self.assertEqual(status, 400)
        self.assertEqual(result["error"], "invalid_idempotency_key")
        status, result = attempt({"Idempotency-Key": key})
        self.assertEqual(status, 400)
        self.assertEqual(result["error"], "invalid_content_hash")
        status, result = attempt({"Idempotency-Key": key, "X-Content-SHA256": "not-a-digest"})
        self.assertEqual(status, 400)
        self.assertEqual(result["error"], "invalid_content_hash")
        status, result = attempt({"Idempotency-Key": "short", "X-Content-SHA256": hashlib.sha256(body).hexdigest()})
        self.assertEqual(status, 400)
        self.assertEqual(result["error"], "invalid_idempotency_key")
        self.assertEqual(self.rows_for_title("缺少请求头的一篇"), [])

    def test_schema_true_is_not_accepted_as_1(self):
        for bad in (True, 2, "1", 1.0, None):
            payload = self.document(title=f"坏 schema {bad!r}")
            payload["schema"] = bad
            status, result = self.post(payload)
            self.assertEqual(status, 400, f"schema={bad!r} should be refused: {result}")
            self.assertEqual(result["error"], "invalid_document")
            self.assertIn("schema", result["message"])

    def test_lone_surrogates_are_rejected_cleanly(self):
        for field in ("title", "tags", "body", "attachment"):
            payload = self.document(title=f"孤立代理项 {field}")
            if field == "title":
                payload["title"] = "SURROGATE_MARKER"
                replace = b"SURROGATE_MARKER"
            elif field == "tags":
                payload["tags"] = ["SURROGATE_MARKER"]
                replace = b"SURROGATE_MARKER"
            elif field == "body":
                payload["body"] = "SURROGATE_MARKER"
                replace = b"SURROGATE_MARKER"
            else:
                payload["attachments"] = [{"name": "a.txt", "purpose": "x", "content": "SURROGATE_MARKER"}]
                replace = b"SURROGATE_MARKER"
            raw = json.dumps(payload, ensure_ascii=True).encode("ascii").replace(replace, b"\\ud800")
            status, result = self.post(None, body_bytes=raw)
            self.assertEqual(status, 400, f"{field}: {result}")
            self.assertEqual(result["error"], "invalid_document")
            self.assertIn("UTF-8", result["message"])

    def test_structured_flag_covers_tier_body_gaps_and_downgrade(self):
        cases = [
            ("tier-only", {"tier": "thin", "steps": [], "pitfalls": [], "body": "## 结论\n\n只有结论。"}, 1),
            ("body-gaps-only", {"body_gaps": 2, "body": "## 结论\n\n还有两处待补。"}, 1),
            ("downgrade-only", {
                "status_downgraded": {"from": "verified", "to": "unverified", "reason": "marker"},
                "body": "## 结论\n\n带标记。",
            }, 1),
            ("conclusion", {"conclusion": "这是一段足够长的结论。", "body": "## 结论\n\n正文。"}, 1),
            ("legacy", {"body": "只有正文，没有结构化字段。"}, 0),
        ]
        for label, fields, expected in cases:
            status, accepted = self.post(self.document(title=f"结构化口径-{label}", **fields))
            self.assertEqual(status, 202, f"{label}: {accepted}")
            full = self.fetch(accepted["id"])
            self.assertEqual(full["structured"], expected, label)
        status, accepted = self.post(self.document(title="结构化口径-零 body_gaps", body_gaps=0, body="## 结论\n\n正文。"))
        self.assertEqual(status, 202, accepted)
        self.assertEqual(self.fetch(accepted["id"])["structured"], 0, "body_gaps=0 alone is not a structured field")

    def test_upper_boundaries_are_accepted(self):
        status, payload = self.post(self.document(
            title="边界值",
            body="B" * 450_000,
            tier="full",
            source="s" * 512,
            captured_at="2026-12-13T02:00:00.000Z",
            environment=["x" * 200] * 20,
            steps=["y" * 8_000] * 30,
            pitfalls=["z" * 2_000] * 20,
            record_paths=["p" * 300] * 10,
            evidence="e" * 20_000,
            conclusion="c" * 4_000,
            verified_scope="v" * 2_000,
            tags=["t" * 40] * 12,
        ))
        self.assertEqual(status, 202, payload)
        status, accepted = self.post(self.document(
            title="T" * 256,
            body="边界标题与 source。" + "s" * 495,
            conditions="k" * 4_000,
            attachments=[{"name": "f.txt", "purpose": "p" * 300, "content": "c" * 2_000_000}],
        ))
        self.assertEqual(status, 202, accepted)

    def test_over_limit_fields_are_rejected(self):
        overrides_list = [
            ({"title": "T" * 257}, "title"),
            ({"source": "s" * 513}, "source"),
            ({"captured_at": "t" * 41}, "captured_at"),
            ({"date": "2026/12/13"}, "date"),
            ({"conclusion": "c" * 4_001}, "conclusion"),
            ({"conditions": "k" * 4_001}, "conditions"),
            ({"evidence": "e" * 20_001}, "evidence"),
            ({"verified_scope": "v" * 2_001}, "verified_scope"),
            ({"body": "B" * 450_001}, "body"),
            ({"environment": ["x"] * 21}, "environment"),
            ({"environment": ["x" * 201]}, "environment"),
            ({"steps": ["s"] * 31}, "steps"),
            ({"steps": ["s" * 8_001]}, "steps"),
            ({"pitfalls": ["p"] * 21}, "pitfalls"),
            ({"pitfalls": ["p" * 2_001]}, "pitfalls"),
            ({"record_paths": ["r"] * 11}, "record_paths"),
            ({"record_paths": ["r" * 301]}, "record_paths"),
            ({"tags": ["t"] * 13}, "tag"),
            ({"tags": ["t" * 41]}, "tag"),
            ({"attachments": [{"name": f"a{i}.txt", "purpose": "", "content": ""} for i in range(21)]}, "attachments"),
            ({"attachments": [{"name": "a.txt", "purpose": "p" * 301, "content": ""}]}, "purpose"),
            ({"attachments": [{"name": "a.txt", "purpose": "", "content": "c" * 2_000_001}]}, "attachment content too large"),
        ]
        for index, (overrides, needle) in enumerate(overrides_list):
            overrides = dict(overrides)
            overrides.setdefault("title", f"越界字段-{index}")
            status, result = self.post(self.document(**overrides))
            self.assertEqual(status, 400, f"{needle} should have been refused: {result}")
            self.assertEqual(result["error"], "invalid_document")
            self.assertIn(needle, result["message"])

    def test_tier_and_body_gaps_are_validated(self):
        for overrides, needle in [
            ({"tier": "medium"}, "tier"),
            ({"tier": 1}, "tier"),
            ({"body_gaps": -1}, "body_gaps"),
            ({"body_gaps": 1.5}, "body_gaps"),
            ({"body_gaps": True}, "body_gaps"),
            ({"body_gaps": "2"}, "body_gaps"),
            ({"body_gaps": 10**30}, "body_gaps"),
        ]:
            payload = self.document(title=f"坏 tier {needle} {overrides!r}", **overrides)
            status, result = self.post(payload)
            self.assertEqual(status, 400, f"{overrides!r}: {result}")
            self.assertEqual(result["error"], "invalid_document")
            self.assertIn(needle, result["message"])
        status, accepted = self.post(self.document(title="tier thin 与 body_gaps", tier="thin", body_gaps=0, body="## 结论\n\n正文。"))
        self.assertEqual(status, 202, accepted)
        full = self.fetch(accepted["id"])
        self.assertEqual(full["tier"], "thin")
        self.assertEqual(full["body_gaps"], 0)

    def test_malformed_structured_fields_are_rejected(self):
        for overrides, needle in [
            ({"environment": "RDK X5"}, "environment"),
            ({"environment": ["x"] * 21}, "environment"),
            ({"steps": [1, 2]}, "steps"),
            ({"evidence": "x" * 20_001}, "evidence"),
            ({"verified_scope": "x" * 2_001}, "verified_scope"),
            ({"gaps": [{"key": "Not A Key", "label": "x"}]}, "gap key"),
            ({"gaps": [{"key": "ok", "label": ""}]}, "gap label"),
            ({"gaps": [{"key": "ok", "label": "x"}] * 41}, "gaps"),
            ({"status_downgraded": {"from": "verified", "to": "nonsense", "reason": "x"}}, "from/to"),
            ({"status_downgraded": {"from": "verified", "to": "unverified", "reason": ""}}, "reason"),
        ]:
            payload = self.document(title=f"坏字段 {needle}", **overrides)
            status, result = self.post(payload)
            self.assertEqual(status, 400, f"{overrides} should have been refused")
            self.assertEqual(result["error"], "invalid_document")
            self.assertIn(needle, result["message"])

    def test_empty_body_is_still_refused(self):
        for body in ("", "   "):
            status, result = self.post(self.document(title=f"空正文 {body!r}", body=body))
            self.assertEqual(status, 400)
            self.assertEqual(result["error"], "invalid_document")
            self.assertIn("body", result["message"])

    def test_client_gaps_are_stored_beside_the_server_verdict(self):
        client_gaps = [{"key": "steps", "label": "步骤"}]
        status, accepted = self.post(self.document(
            title="客户端 gaps 与服务器 gaps",
            body="## 现象\n\n只有一节。",
            verified_scope="已实测。",
            record_paths=["CAPTURE.md"],
            conclusion="结论放在这里够长。",
            gaps=client_gaps,
        ))
        self.assertEqual(status, 202, accepted)
        full = self.fetch(accepted["id"])
        self.assertEqual(full["client_gaps"], client_gaps)
        keys = [gap["key"] for gap in full["gaps"]]
        self.assertEqual(keys, ["decision_order", "command_output", "misjudgement", "reasons", "fallback", "troubleshooting"])
        self.assertEqual(full["gap_count"], 6)

        status, empty = self.post(self.document(title="客户端 gaps 为空", body="## 现象\n\n正文。", gaps=[]))
        self.assertEqual(status, 202, empty)
        self.assertEqual(self.fetch(empty["id"])["client_gaps"], [])

        status, absent = self.post(self.document(title="客户端没发 gaps", body="## 现象\n\n正文。"))
        self.assertEqual(status, 202, absent)
        self.assertIsNone(self.fetch(absent["id"])["client_gaps"])

    def rows_for_title(self, title):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        try:
            return list(conn.execute("SELECT * FROM documents WHERE title = ?", (title,)))
        finally:
            conn.close()


class TestAttachments(CollectorCase):
    def test_valid_attachment_names_are_accepted(self):
        for index, name in enumerate([
            "log file (1).txt",
            "数据-日志.md",
            "notes_v2.tar.gz",
            "图片(终版).png",
            "README.md",
        ]):
            status, accepted = self.post(self.document(
                title=f"合法附件名-{index}",
                attachments=[{"name": name, "purpose": "purpose for " + name, "content": "content"}],
            ))
            self.assertEqual(status, 202, f"{name}: {accepted}")
            full = self.fetch(accepted["id"])
            self.assertEqual(full["attachments"][0]["name"], name)
            self.assertEqual(full["attachments"][0]["purpose"], "purpose for " + name)

    def test_invalid_attachment_names_are_rejected(self):
        invalid = [
            "dir/file.txt",
            "dir\\file.txt",
            "`code`.txt",
            "bad\nname.txt",
            "bad\tname.txt",
            "bad\x00name.txt",
            "bad\x7fname.txt",
            "bad\u0085name.txt",
            "bad\u2028name.txt",
            ".hidden",
            "..",
            ".",
            "",
            "   ",
            "x" * 121,
        ]
        for index, name in enumerate(invalid):
            status, result = self.post(self.document(
                title=f"非法附件名-{index}",
                attachments=[{"name": name, "purpose": "p", "content": "c"}],
            ))
            self.assertEqual(status, 400, f"{name!r} should be refused: {result}")
            self.assertEqual(result["error"], "invalid_document")
            self.assertIn("name", result["message"].lower())

    def test_attachment_boundaries_and_total(self):
        status, accepted = self.post(self.document(
            title="两兆附件",
            attachments=[{"name": "big.txt", "purpose": "p", "content": "a" * 2_000_000}],
        ))
        self.assertEqual(status, 202, accepted)
        full = self.fetch(accepted["id"])
        self.assertEqual(len(full["attachments"][0]["content"]), 2_000_000)

        status, accepted = self.post(self.document(
            title="二十个附件",
            attachments=[{"name": f"f{i}.txt", "purpose": "", "content": "x"} for i in range(20)],
        ))
        self.assertEqual(status, 202, accepted)
        summary = self.get("/admin/documents", params={"q": "二十个附件"})[1]["documents"][0]
        self.assertEqual(summary["attachment_count"], 20)

        original = self.ingest.MAX_ATTACHMENT_TOTAL_BYTES
        self.ingest.MAX_ATTACHMENT_TOTAL_BYTES = 10
        try:
            status, result = self.post(self.document(
                title="附件总量超限",
                attachments=[
                    {"name": "a.txt", "purpose": "", "content": "12345"},
                    {"name": "b.txt", "purpose": "", "content": "123456"},
                ],
            ))
            self.assertEqual(status, 400, result)
            self.assertIn("attachments total too large", result["message"])
        finally:
            self.ingest.MAX_ATTACHMENT_TOTAL_BYTES = original


class TestSixSectionDetection(CollectorCase):
    """The heading/section/content rules, shared with the TypeScript client."""

    def sections(self, body):
        return self.ingest.satisfied_sections(body)

    def assert_sections(self, body, expected):
        self.assertEqual(self.sections(body), set(expected), body)

    def test_standard_names_and_synonyms(self):
        standard = "\n\n".join(f"## {heading}\n\n不适用" for heading in (
            "决策与判定顺序", "命令与期望输出", "误判反例", "理由与注意", "兜底与局限", "故障速查",
        ))
        self.assert_sections(standard, {
            "decision_order", "command_output", "misjudgement", "reasons", "fallback", "troubleshooting",
        })
        synonyms = "\n\n".join(f"## {heading}\n\n内容" for heading in (
            "判定顺序", "命令与判据", "常见误判", "注意事项", "局限与边界", "排错",
        ))
        self.assert_sections(synonyms, {
            "decision_order", "command_output", "misjudgement", "reasons", "fallback", "troubleshooting",
        })
        self.assert_sections("## 何时用哪条\n\nA\n\n## 验证命令\n\nB\n\n## 反例\n\nC\n\n## 为什么\n\nD\n\n## 何时该停\n\nE\n\n## 常见故障\n\nF", {
            "decision_order", "command_output", "misjudgement", "reasons", "fallback", "troubleshooting",
        })

    def test_numbering_emphasis_and_backticks_are_cleaned(self):
        body = (
            "## 1. 决策与判定顺序\n\nA\n\n"
            "## 2、命令与期望输出\n\nB\n\n"
            "### **误判反例**\n\nC\n\n"
            "## `理由与注意`\n\nD\n\n"
            "## 一、兜底与局限\n\nE\n\n"
            "## （六）故障速查\n\n不适用"
        )
        self.assert_sections(body, {
            "decision_order", "command_output", "misjudgement", "reasons", "fallback", "troubleshooting",
        })

    def test_prefix_matching_and_false_positive_phrases(self):
        self.assert_sections("## 决策与判定顺序（先看 A）\n\nA", {"decision_order"})
        self.assert_sections("## 故障速查表\n\nA", {"troubleshooting"})
        # Short synonyms need an exact heading or a separator after them.
        self.assert_sections("## 排错指南\n\nA", set())
        self.assert_sections("## 排错：常见现象\n\nA", {"troubleshooting"})
        self.assert_sections("## 反例 (失败路径)\n\nA", {"misjudgement"})
        self.assert_sections("## 为什么本文没有故障速查\n\nA", set())
        self.assert_sections("## 为什么：因为\n\nA", {"reasons"})

    def test_empty_headings_do_not_satisfy(self):
        self.assert_sections("## 故障速查\n\n## 兜底与局限\n\n不适用", {"fallback"})
        self.assert_sections("## 故障速查", set())
        self.assert_sections("## 故障速查\n\n   \n\t\n## 其他\n\n内容", set())
        self.assert_sections("## 故障速查\n\n不适用", {"troubleshooting"})
        self.assert_sections("## 故障速查\n\n无", {"troubleshooting"})

    def test_subheading_counts_as_section_content(self):
        self.assert_sections("## 决策与判定顺序\n\n### 先看 A\n\n- 再看 B", {"decision_order"})
        self.assert_sections("## 决策与判定顺序\n\n### 子节\n\n## 兜底与局限\n\n不适用", {"decision_order", "fallback"})

    def test_fenced_blocks_hide_headings_and_count_as_content(self):
        # A heading inside a plain fence is not a section; the fence itself is
        # content for the section that contains it.
        body = "## 命令与期望输出\n\n```sh\n## 故障速查\necho hi\n```\n"
        self.assert_sections(body, {"command_output"})
        # Tilde fences work the same way.
        body = "## 命令与期望输出\n\n~~~sh\n## 故障速查\n~~~\n"
        self.assert_sections(body, {"command_output"})
        # A section whose only content is a fenced block still has content.
        body = "## 命令与期望输出\n\n```sh\nprobe\n```\n\n## 故障速查\n\n```\n\n```"
        self.assert_sections(body, {"command_output", "troubleshooting"})

    def test_unclosed_fence_runs_to_the_end(self):
        body = "## 命令与期望输出\n\n```sh\necho hi\n## 故障速查\n\n这里有内容"
        self.assert_sections(body, {"command_output"})
        body = "## 命令与期望输出\n\n~~~\n## 故障速查\n~~~"  # closed tilde fence
        self.assert_sections(body, {"command_output"})

    def test_longer_fences_nest_shorter_ones(self):
        body = "## 兜底与局限\n\n````md\n```\n## 故障速查\n```\n````\n\n## 故障速查\n\n不适用"
        self.assert_sections(body, {"fallback", "troubleshooting"})
        # A 3-backtick line does not close a 4-backtick fence, so the heading
        # after it is still inside the outer fence.
        body = "````\n```\n## 故障速查\n```\n## 兜底与局限\n\n不适用"
        self.assert_sections(body, set())
        # A longer run does close a shorter fence: 4 backticks end a 3-fence.
        body = "```\n## 故障速查\n````\n\n## 兜底与局限\n\n不适用"
        self.assert_sections(body, {"fallback"})

    def test_indented_and_inline_markers(self):
        # Only column-0 ATX headings count, as in the client.
        self.assert_sections("  ## 故障速查\n\n不适用", set())
        self.assert_sections("## `故障速查`\n\n不适用", {"troubleshooting"})
        self.assert_sections("段落里的 ``` 不是围栏。\n\n## 故障速查\n\n不适用", {"troubleshooting"})

    def test_shared_fixture_cases(self):
        if not os.path.exists(GAP_FIXTURE):
            self.skipTest(f"shared fixture not present: {GAP_FIXTURE}")
        with open(GAP_FIXTURE, encoding="utf-8") as handle:
            fixture = json.load(handle)
        cases = fixture.get("cases", []) if isinstance(fixture, dict) else fixture
        self.assertIsInstance(cases, list)
        self.assertGreater(len(cases), 0)
        section_order = [key for key, _label, _names in self.ingest.BODY_SECTIONS]
        for index, case in enumerate(cases):
            name = case.get("name", f"case-{index}")
            body = case.get("body", case.get("markdown", case.get("input")))
            self.assertIsInstance(body, str, f"case {index} has no body: {case}")
            document = case.get("document", {})
            expected_section_gaps = case.get("expected_section_gaps")
            expected_gap_keys = case.get("expected_gap_keys")
            self.assertIsInstance(expected_section_gaps, list, f"{name}: expected_section_gaps")
            self.assertIsInstance(expected_gap_keys, list, f"{name}: expected_gap_keys")
            # The six-section verdict: keys not satisfied, in canonical order.
            satisfied = self.sections(body)
            missing_sections = [key for key in section_order if key not in satisfied]
            if document.get("tier") == "full":
                self.assertEqual(missing_sections, expected_section_gaps, f"{name}: section gaps")
            # The full server-side verdict for the document's tier and fields.
            server_gaps = self.ingest.expected_gaps(body, document)
            self.assertEqual([gap["key"] for gap in server_gaps], expected_gap_keys, f"{name}: gap keys")


class TestServerSideGaps(CollectorCase):
    def gaps_of(self, **fields):
        status, accepted = self.post(self.document(**fields))
        self.assertEqual(status, 202, accepted)
        return self.fetch(accepted["id"])

    def test_full_tier_complete_document_has_no_gaps(self):
        full = self.gaps_of(body=SIX_SECTIONS, tier="full", verified_scope="已实测。", record_paths=["CAPTURE.md"])
        self.assertEqual(full["gaps"], [])
        self.assertEqual(full["gap_count"], 0)

    def test_full_tier_allows_custom_structure_and_reports_missing_fields(self):
        full = self.gaps_of(body="## 现象\n\n掉帧。\n\n## 处理\n\n换线。", tier="full",
                            verified_scope="已实测。", record_paths=["CAPTURE.md"])
        self.assertEqual(full["gaps"], [])
        self.assertEqual(full["gap_count"], 0)
        full = self.gaps_of(title="完整六节但缺字段", body=SIX_SECTIONS, tier="full")
        self.assertEqual([gap["key"] for gap in full["gaps"]], ["verified_scope", "record_paths"])
        self.assertEqual(full["gap_count"], 2)

    def test_legacy_counts_empty_sections_as_gaps(self):
        body = "## 决策与判定顺序\n\nA\n\n## 命令与期望输出\n\nB\n\n## 误判反例\n\nC\n\n## 理由与注意\n\nD\n\n## 兜底与局限\n\nE\n\n## 故障速查\n"
        full = self.gaps_of(title="空标题的一节", body=body, verified_scope="已实测。", record_paths=["CAPTURE.md"])
        self.assertEqual([gap["key"] for gap in full["gaps"]], ["troubleshooting"])
        body = "## 决策与判定顺序\n\nA\n\n## 命令与期望输出\n\nB\n\n## 误判反例\n\nC\n\n## 理由与注意\n\nD\n\n## 兜底与局限\n\nE\n\n## 故障速查\n\n不适用"
        full = self.gaps_of(title="不适用的一节", body=body, verified_scope="已实测。", record_paths=["CAPTURE.md"])
        self.assertEqual(full["gaps"], [])

    def test_legacy_fence_rules_match_the_client(self):
        body = "## 决策与判定顺序\n\nA\n\n## 命令与期望输出\n\n```sh\n## 故障速查\necho hi\n```\n\n## 误判反例\n\nC\n\n## 理由与注意\n\nD\n\n## 兜底与局限\n\nE"
        full = self.gaps_of(title="围栏内的伪标题", body=body, verified_scope="已实测。", record_paths=["CAPTURE.md"])
        self.assertEqual([gap["key"] for gap in full["gaps"]], ["troubleshooting"])

    def test_thin_tier_only_checks_steps_pitfalls_evidence(self):
        full = self.gaps_of(title="薄档齐全", body="## 结论\n\n只有结论，没有六节。", tier="thin",
                            steps=["做这个"], pitfalls=["别那样"], evidence="实测输出。")
        self.assertEqual(full["gaps"], [])
        self.assertEqual(full["gap_count"], 0)
        self.assertEqual(full["structured"], 1)

    def test_thin_tier_reports_missing_fields_only(self):
        full = self.gaps_of(title="薄档缺字段", body="## 结论\n\n只有结论。", tier="thin",
                            verified_scope="已实测。", record_paths=["CAPTURE.md"])
        self.assertEqual([gap["key"] for gap in full["gaps"]], ["steps", "pitfalls", "evidence"])
        full = self.gaps_of(title="薄档空数组", body="## 结论\n\n只有结论。", tier="thin",
                            steps=[], pitfalls=[], evidence="")
        self.assertEqual([gap["key"] for gap in full["gaps"]], ["steps", "pitfalls", "evidence"])

    def test_legacy_tier_keeps_the_old_rule(self):
        full = self.gaps_of(title="旧客户端六节不全", body="## 现象\n\n掉帧。", verified_scope="已实测。", record_paths=["CAPTURE.md"])
        self.assertEqual([gap["key"] for gap in full["gaps"]], [
            "decision_order", "command_output", "misjudgement", "reasons", "fallback", "troubleshooting",
        ])
        self.assertIsNone(full["tier"])
        full = self.gaps_of(title="旧客户端字段也不全", body="## 现象\n\n掉帧。", conclusion="掉帧是采集侧。")
        keys = [gap["key"] for gap in full["gaps"]]
        self.assertEqual(keys[:2], ["verified_scope", "record_paths"])
        self.assertEqual(len(keys), 8)

    def test_a_field_only_document_reports_the_missing_fields(self):
        full = self.gaps_of(title="只有字段的薄线索", body="有正文但是字段少", conclusion="够长的结论内容在这里。",
                            verified_scope="已实测。")
        keys = [gap["key"] for gap in full["gaps"]]
        self.assertIn("decision_order", keys)
        self.assertIn("record_paths", keys)
        self.assertNotIn("verified_scope", keys)

    def test_thin_document_with_empty_body_is_refused(self):
        status, payload = self.post(self.document(title="空正文薄线索", body="", tier="thin"))
        self.assertEqual(status, 400, "a document with an empty body is refused, as before")
        self.assertEqual(payload["error"], "invalid_document")


class TestDocumentIdentity(CollectorCase):
    """A title is a document's identity: a re-upload replaces it, never adds a row."""

    def rows_for(self, title):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        try:
            return list(conn.execute("SELECT * FROM documents WHERE title = ?", (title,)))
        finally:
            conn.close()

    def test_a_gap_fix_replaces_the_document_instead_of_adding_one(self):
        # Exactly what the gap-repair loop does: capture, read the gaps, patch them.
        first = self.post(self.document(
            title="回环补缺口的一篇", body=SIX_SECTIONS, tier="full", captured_at="2026-12-13T01:00:00.000Z",
        ))
        self.assertEqual(first[0], 202)
        self.assertFalse(first[1]["revision"])
        self.assertEqual(self.rows_for("回环补缺口的一篇")[0]["gap_count"], 2)
        second = self.post(self.document(
            title="回环补缺口的一篇",
            body=SIX_SECTIONS,
            tier="full",
            body_gaps=0,
            captured_at="2026-12-13T02:00:00.000Z",
            verified_scope="已实测。",
            record_paths=["CAPTURE.md"],
        ))
        self.assertEqual(second[0], 202)
        self.assertTrue(second[1]["revision"], "the same title must be a revision, not a new document")
        self.assertFalse(second[1]["duplicate"])

        rows = self.rows_for("回环补缺口的一篇")
        self.assertEqual(len(rows), 1, "one document, one row")
        self.assertEqual(rows[0]["id"], first[1]["id"], "the id survives a revision")
        self.assertEqual(rows[0]["revisions"], 2)
        # The stored row is the patched one: the gap is gone and the new
        # columns are updated by the revision too.
        self.assertEqual(rows[0]["gap_count"], 0)
        self.assertEqual(rows[0]["record_paths"], '["CAPTURE.md"]')
        self.assertEqual(rows[0]["captured_at"], "2026-12-13T02:00:00.000Z")
        self.assertEqual(rows[0]["body_gaps"], 0)
        self.assertEqual(rows[0]["tier"], "full")
        self.assertGreaterEqual(rows[0]["received_ts"], TS_F)

    def test_the_revision_counter_grows(self):
        self.post(self.document(title="改了三次的一篇"))
        self.post(self.document(title="改了三次的一篇", status="unverified"))
        self.post(self.document(title="改了三次的一篇", status="draft"))
        rows = self.rows_for("改了三次的一篇")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["revisions"], 3)
        self.assertEqual(rows[0]["status"], "draft")

    def test_the_same_title_under_two_installs_is_two_documents(self):
        self.post(self.document(title="同名不同人", install_id=INSTALL_A))
        self.post(self.document(title="同名不同人", install_id=INSTALL_C))
        self.assertEqual(len(self.rows_for("同名不同人")), 2)

    def test_a_byte_identical_payload_is_still_a_duplicate(self):
        payload = self.document(title="完全一样的一份")
        body = json.dumps(payload, ensure_ascii=False).encode()
        key = hashlib.sha256(body).hexdigest()
        first = self.post(payload, idempotency_key=key)
        second = self.post(payload, idempotency_key=key)
        self.assertEqual(second[0], 202)
        self.assertTrue(second[1]["duplicate"])
        self.assertFalse(second[1]["revision"])
        rows = self.rows_for("完全一样的一份")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["revisions"], 1)

    def test_out_of_order_revisions_in_one_second_keep_both_originals_and_the_newest_view(self):
        title = "同秒内乱序送达"
        latest = "2026-12-21T12:00:00.950Z"
        first = self.post(self.document(title=title, captured_at=latest))
        self.assertEqual(first[0], 202)
        older = self.post(self.document(title=title, captured_at="2026-12-21T20:00:00.120+08:00"))
        self.assertEqual(older[0], 202)
        self.assertTrue(older[1]["duplicate"])
        self.assertFalse(older[1]["revision"])
        current, = self.rows_for(title)
        self.assertEqual((current["captured_at"], current["revisions"]), (latest, 1))
        with self.ingest.connect() as conn:
            self.assertEqual(conn.execute(
                "SELECT COUNT(*) FROM document_receipts WHERE document_id = ?", (first[1]["id"],)
            ).fetchone()[0], 2)

    def test_an_older_revision_retried_late_does_not_roll_the_document_back(self):
        newer = self.post(self.document(
            title="离线重试回退的一篇", body=SIX_SECTIONS, tier="full", captured_at="2026-12-13T03:00:00.000Z",
            verified_scope="已实测。", record_paths=["CAPTURE.md"], status="verified",
        ))
        self.assertEqual(newer[0], 202)
        late_payload = self.document(
            title="离线重试回退的一篇", body=SIX_SECTIONS, tier="full", captured_at="2026-12-13T01:00:00.000Z",
            status="unverified",
        )
        key = "e" * 64
        older = self.post(late_payload, idempotency_key=key)
        self.assertEqual(older[0], 202)
        self.assertTrue(older[1]["duplicate"], "a late arrival must not change the current document")
        self.assertFalse(older[1]["revision"])
        self.assertEqual(self.post(late_payload, idempotency_key=key), older)
        with self.ingest.connect() as conn:
            receipt = conn.execute(
                "SELECT document_id, raw_body FROM document_receipts WHERE idempotency_key = ?", (key,)
            ).fetchone()
        self.assertEqual(receipt["document_id"], newer[1]["id"])
        self.assertEqual(json.loads(receipt["raw_body"]), late_payload)
        rows = self.rows_for("离线重试回退的一篇")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["revisions"], 1)
        self.assertEqual(rows[0]["status"], "verified")
        self.assertEqual(rows[0]["captured_at"], "2026-12-13T03:00:00.000Z")
        # A newer revision still wins, even when the clock is only a minute later.
        newer_two = self.post(self.document(
            title="离线重试回退的一篇", body=SIX_SECTIONS, tier="full", captured_at="2026-12-13T03:01:00.000Z",
            verified_scope="已实测。", record_paths=["CAPTURE.md"], status="draft",
        ))
        self.assertTrue(newer_two[1]["revision"])
        self.assertEqual(self.rows_for("离线重试回退的一篇")[0]["status"], "draft")

    def test_a_title_change_on_update_keeps_the_same_row_and_id(self):
        first = self.post(self.document(
            title="改标题前的一张", body=SIX_SECTIONS, tier="full", captured_at="2026-12-13T04:00:00.000Z",
            verified_scope="已实测。", record_paths=["CAPTURE.md"],
        ))
        self.assertEqual(first[0], 202)
        second = self.post(self.document(
            title="改标题后的一张", previous_title="改标题前的一张", body=SIX_SECTIONS, tier="full",
            captured_at="2026-12-13T04:01:00.000Z", verified_scope="已实测。", record_paths=["CAPTURE.md"],
        ))
        self.assertEqual(second[0], 202)
        self.assertTrue(second[1]["revision"])
        self.assertFalse(second[1]["duplicate"])
        self.assertEqual(second[1]["id"], first[1]["id"])
        self.assertEqual(len(self.rows_for("改标题前的一张")), 0)
        rows = self.rows_for("改标题后的一张")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], first[1]["id"])
        self.assertEqual(rows[0]["revisions"], 2)
        self.assertEqual(rows[0]["title"], "改标题后的一张")

    def test_delayed_rename_can_match_a_prior_receipt_only_in_the_same_install(self):
        key = "0917" * 16
        first = self.post(self.document(title="first delivered title"), idempotency_key=key)
        self.assertEqual(first[0], 202)
        # Another installation presenting this key may only create its own document.
        unrelated = self.post(self.document(title="same symptom elsewhere", install_id=INSTALL_C, previous_submission=key))
        self.assertEqual(unrelated[0], 202)
        self.assertNotEqual(unrelated[1]["id"], first[1]["id"])
        self.assertEqual(self.post(self.document(title="bad link", previous_submission="bad"))[0], 400)
        revised = self.post(self.document(title="final title", previous_submission=key))
        self.assertEqual(revised[0], 202)
        self.assertEqual(revised[1]["id"], first[1]["id"])
        self.assertTrue(revised[1]["revision"])
        self.assertEqual(len(self.rows_for("first delivered title")), 0)
        self.assertEqual(len(self.rows_for("final title")), 1)

    def test_the_identity_index_exists_once_the_library_is_clean(self):
        conn = sqlite3.connect(self.db)
        try:
            indexes = {row[1] for row in conn.execute("PRAGMA index_list(documents)")}
            unique = {row[1] for row in conn.execute("PRAGMA index_list(documents)") if row[2]}
        finally:
            conn.close()
        self.assertIn(self.ingest.IDENTITY_INDEX, indexes)
        self.assertIn(self.ingest.IDENTITY_INDEX, unique)


class TestReceipts(CollectorCase):
    def test_failed_receipt_or_document_write_rolls_back_both(self):
        original = self.document(body="original")
        document_id = self.post(original)[1]["id"]
        for operation in ("INSERT ON document_receipts", "INSERT ON documents", "UPDATE ON documents"):
            for failure in ("ABORT, 'write failed'", "IGNORE"):
                with self.subTest(operation=operation, failure=failure), self.ingest.connect() as conn:
                    key = hashlib.sha256((operation + failure).encode()).hexdigest()
                    title = key if operation == "INSERT ON documents" else original["title"]
                    conn.execute(f"""CREATE TRIGGER fail_write BEFORE {operation}
                                     BEGIN SELECT RAISE({failure}); END""")
                    try:
                        response = self.post(self.document(title=title), idempotency_key=key)
                        self.assertEqual(response, (503, {"error": "storage_unavailable"}))
                    finally:
                        conn.execute("DROP TRIGGER fail_write")
                    for table in ("documents", "document_receipts"):
                        self.assertIsNone(conn.execute(
                            f"SELECT 1 FROM {table} WHERE idempotency_key = ?", (key,)
                        ).fetchone())
                    self.assertEqual(self.fetch(document_id)["body"], "original")

    def test_sql_cannot_change_or_remove_a_receipt(self):
        key = "d" * 64
        self.assertEqual(self.post(self.document(), idempotency_key=key)[0], 202)
        with sqlite3.connect(self.db) as conn:
            # REPLACE can bypass a DELETE trigger on default SQLite connections.
            conn.execute("PRAGMA recursive_triggers=OFF")
            select = "SELECT * FROM document_receipts WHERE idempotency_key = ?"
            original = conn.execute(select, (key,)).fetchone()
            for sql in (
                "UPDATE document_receipts SET raw_body = X'00' WHERE idempotency_key = ?",
                "DELETE FROM document_receipts WHERE idempotency_key = ?",
                "INSERT OR REPLACE INTO document_receipts "
                "(idempotency_key, document_id, content_hash, received_ts, raw_body) "
                "SELECT idempotency_key, document_id, content_hash, received_ts, X'00' "
                "FROM document_receipts WHERE idempotency_key = ?",
            ):
                with self.subTest(sql=sql), self.assertRaises(sqlite3.IntegrityError):
                    conn.execute(sql, (key,))
                self.assertEqual(conn.execute(select, (key,)).fetchone(), original)

    def test_retry_after_rename_and_reopen_uses_the_original_receipt(self):
        payload = self.document(body="old")
        key = "c" * 64
        status, first = self.post(payload, idempotency_key=key)
        self.assertEqual(status, 202)
        renamed = {**payload, "title": "new title", "previous_title": payload["title"], "body": "new"}
        self.assertEqual(self.post(renamed)[1]["id"], first["id"])
        self.ingest.init_db()
        self.assertEqual(self.post(payload, idempotency_key=key), (202, {**first, "duplicate": True}))
        status, conflict = self.post({**payload, "body": "conflict"}, idempotency_key=key)
        self.assertEqual(status, 409)
        self.assertEqual(conflict["id"], first["id"])
        with self.ingest.connect() as conn:
            count = conn.execute(
                "SELECT COUNT(*) FROM document_receipts WHERE document_id = ?", (first["id"],)
            ).fetchone()[0]
        self.assertEqual(count, 2)
        self.assertEqual(self.get("/admin/documents", params={"q": payload["title"]})[1]["count"], 0)
        latest = self.fetch(first["id"])
        self.assertEqual((latest["title"], latest["body"], latest["revisions"]), ("new title", "new", 2))

    def test_revisions_keep_exact_bytes_but_readers_only_see_the_latest_document(self):
        payload = self.document(
            body="superseded-text",
            attachments=[{"name": "old.txt", "content": "已送达"}],
        )
        original = json.dumps(payload, ensure_ascii=False, indent=2).encode() + b"\n"
        updated = json.dumps({**payload, "body": "corrected", "attachments": []}).encode()
        first = self.post(None, idempotency_key="a" * 64, body_bytes=original)
        self.assertEqual(first[0], 202)
        document_id = first[1]["id"]
        second = self.post(None, idempotency_key="b" * 64, body_bytes=updated)
        self.assertEqual(second, (202, {"id": document_id, "duplicate": False, "revision": True}))

        with self.ingest.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM document_receipts WHERE document_id = ? ORDER BY idempotency_key",
                (document_id,),
            ).fetchall()
        self.assertEqual([r["raw_body"] for r in rows], [original, updated])
        for row, raw in zip(rows, (original, updated)):
            self.assertEqual(row["content_hash"], hashlib.sha256(raw).hexdigest())
            self.assertIsInstance(row["received_ts"], int)
            self.assertIsNone(row["legacy_snapshot"])
        latest = self.fetch(document_id)
        self.assertEqual(latest["body"], "corrected")
        self.assertEqual(latest["attachments"], [])
        self.assertEqual(latest["received_ts"], rows[1]["received_ts"])
        self.assertNotIn("raw_body", latest)
        self.assertNotIn("legacy_snapshot", latest)
        self.assertEqual(self.get("/admin/documents", params={"q": "superseded-text"})[1]["count"], 0)
        self.assertEqual(self.get("/admin/receipts")[0], 404)
        self.assertEqual(self.get(f"/admin/documents/{document_id}/history")[0], 404)

    def test_no_network_deletion_even_with_a_read_token(self):
        document_id = self.post(self.document())[1]["id"]
        for port, route in [(self.ingest_port, "v1"), (self.admin_port, "admin")]:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request("DELETE", f"/{route}/documents/{document_id}",
                             headers={"Authorization": f"Bearer {TEST_TOKEN}"})
                self.assertEqual(conn.getresponse().status, 501)
            finally:
                conn.close()
        self.assertIsNotNone(self.row(document_id))


class TestDedupe(CollectorCase):
    def test_the_fixture_carried_duplicates_that_dedupe_collapsed(self):
        if not self.external_fixture:
            self.assertGreater(self.deduped["documents_superseded"], 0)
        self.assertEqual(self.deduped["documents_kept"], self.total_before)
        self.assertEqual(self.snapshot_rows - self.deduped["documents_superseded"], self.total_before)

    def test_dedupe_is_idempotent_and_dry_runnable(self):
        first = self.ingest.dedupe_documents(dry_run=True)
        self.assertEqual(first["documents_superseded"], 0, "the fixture is already collapsed")
        second = self.ingest.dedupe_documents()
        self.assertEqual(second["documents_superseded"], 0)
        self.assertEqual(second["documents_kept"], first["documents_kept"])

    def test_dedupe_keeps_the_row_with_the_newer_received_ts(self):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("DROP INDEX IF EXISTS " + self.ingest.IDENTITY_INDEX)
            title = "旧收集端留下的重复行"
            newer = self.insert_row(
                conn, id="1" * 32, idempotency_key="a" * 64, install_id=INSTALL_C, title=title,
                received_at="2026-12-13T00:00:00+0800", received_ts=1000, body="newer ts, lower rowid",
            )
            self.insert_row(
                conn, id="2" * 32, idempotency_key="b" * 64, install_id=INSTALL_C, title=title,
                received_at="2026-12-12T00:00:00+0800", received_ts=900, body="older ts, higher rowid",
            )
            conn.commit()
            self.assertEqual(newer["received_ts"], 1000)
            dry = self.ingest.dedupe_documents(dry_run=True)
            self.assertEqual(dry["documents_superseded"], 1, "a dry run must find it without writing")
            archived = "SELECT legacy_snapshot FROM document_receipts WHERE document_id = ?"
            self.assertIsNone(conn.execute(archived, ("2" * 32,)).fetchone())
            real = self.ingest.dedupe_documents()
            self.assertEqual(real["documents_superseded"], 1)
            snapshot = conn.execute(archived, ("2" * 32,)).fetchone()
            self.assertIsNotNone(snapshot)
            self.assertEqual(json.loads(snapshot[0])["body"], "older ts, higher rowid")
            kept = list(conn.execute("SELECT id, body FROM documents WHERE title = ?", (title,)))
        finally:
            conn.close()
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0]["id"], "1" * 32, "the newer received_ts wins even with a lower rowid")

    def test_dedupe_breaks_a_same_second_tie_by_rowid(self):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("DROP INDEX IF EXISTS " + self.ingest.IDENTITY_INDEX)
            title = "同一秒的两行"
            self.insert_row(
                conn, id="3" * 32, idempotency_key="c" * 64, install_id=INSTALL_C, title=title,
                received_at="2026-12-13T00:00:00+0800", received_ts=2000, body="first inserted",
            )
            self.insert_row(
                conn, id="4" * 32, idempotency_key="d" * 64, install_id=INSTALL_C, title=title,
                received_at="2026-12-13T00:00:00+0800", received_ts=2000, body="second inserted",
            )
            conn.commit()
            result = self.ingest.dedupe_documents()
            self.assertEqual(result["documents_superseded"], 1)
            kept = list(conn.execute("SELECT id, body FROM documents WHERE title = ?", (title,)))
        finally:
            conn.close()
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0]["id"], "4" * 32, "same received_ts: the later rowid wins")
        self.assertEqual(kept[0]["body"], "second inserted")
        # And the index comes back once the duplicates are gone.
        self.ingest.init_db()
        conn = sqlite3.connect(self.db)
        indexes = {r[1] for r in conn.execute("PRAGMA index_list(documents)")}
        conn.close()
        self.assertIn(self.ingest.IDENTITY_INDEX, indexes)


class TestBackfill(CollectorCase):
    def test_backfill_fills_the_gap_verdict_without_touching_writer_fields(self):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        before = conn.execute("SELECT COUNT(*) FROM documents WHERE gap_count IS NULL").fetchone()[0]
        original_body = conn.execute("SELECT body FROM documents WHERE id = ?", (self.legacy_ids[0],)).fetchone()[0]
        conn.close()
        if before == 0:
            self.skipTest("nothing to backfill")

        dry = self.ingest.backfill_gaps(dry_run=True)
        self.assertGreaterEqual(dry["documents"], before)
        conn = sqlite3.connect(self.db)
        still_null = conn.execute("SELECT COUNT(*) FROM documents WHERE gap_count IS NULL").fetchone()[0]
        conn.close()
        self.assertEqual(still_null, before, "a dry run must not write")

        result = self.ingest.backfill_gaps()
        self.assertGreaterEqual(result["documents"], before)
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        remaining = conn.execute("SELECT COUNT(*) FROM documents WHERE gap_count IS NULL").fetchone()[0]
        row = conn.execute(
            "SELECT gaps, gap_count, structured, body, tier, received_ts FROM documents WHERE id = ?",
            (self.legacy_ids[0],),
        ).fetchone()
        conn.close()
        self.assertEqual(remaining, 0)
        self.assertIsNotNone(row["gaps"])
        self.assertEqual(len(json.loads(row["gaps"])), row["gap_count"])
        # The verdict is real, not a placeholder: a legacy body without the six
        # sections is reported as missing them.
        self.assertGreater(row["gap_count"], 0)
        if not self.external_fixture:
            self.assertEqual(row["gap_count"], 8, "legacy rule: two fields + six sections")
            self.assertIsNone(row["tier"])
            self.assertEqual(row["received_ts"], TS_B)
        # Backfilling does not claim the writer sent structured fields.
        self.assertEqual(row["structured"], 0)
        # And the body is byte-identical to what was there before.
        self.assertEqual(row["body"], original_body)

    def test_backfill_is_idempotent(self):
        self.ingest.backfill_gaps()
        second = self.ingest.backfill_gaps()
        self.assertEqual(second["documents"], 0)

    def test_backfill_tiers_corrects_thin_leads_and_leaves_legacy_documents(self):
        thin_body = "\n\n".join([
            "## 结论\n\n只在实测环境成立的薄线索结论。",
            "## 环境\n\n- RDK X5\n- Ubuntu 22.04",
            "## 状态与验证范围\n\n只测了 A 路径。",
            "## 步骤\n\n1. 跑第一条命令\n\n2. 跑第二条命令",
            "## 证据\n\n实测输出见日志。",
            "## 原始记录\n\n- CAPTURE.md",
        ])
        self.assertEqual(self.post(self.document(
            title="缺坑的薄线索", server_version="0.5.3", body=thin_body,
            conclusion="只在实测环境成立的薄线索结论。", environment=["RDK X5", "Ubuntu 22.04"],
            verified_scope="只测了 A 路径。", steps=["跑第一条命令", "跑第二条命令"],
            evidence="实测输出见日志。", record_paths=["CAPTURE.md"],
        ))[0], 202)
        full_body = (
            "## 决策与判定顺序\n\n先看 A。\n\n## 命令与期望输出\n\n```sh\nprobe\n```\n\n"
            "## 误判反例\n\n把 B 当 A。\n\n## 理由与注意\n\n不照做会读错。\n\n"
            "## 兜底与局限\n\n换板不成立。\n\n## 故障速查\n\n不适用。"
        )
        self.assertEqual(self.post(self.document(
            title="完整档的一篇", server_version="0.5.3", body=full_body,
            conclusion="完整档的结论内容在这里。", environment=["RDK X5"],
            verified_scope="已实测。", record_paths=["CAPTURE.md"],
        ))[0], 202)
        self.assertEqual(self.post(self.document(
            title="旧客户端自由正文", server_version="0.5.2", body="这是一段没有六节标题的旧正文。",
        ))[0], 202)

        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        before = {
            row["title"]: dict(row)
            for row in conn.execute(
                "SELECT title, tier, structured, gap_count FROM documents "
                "WHERE title IN ('缺坑的薄线索', '完整档的一篇', '旧客户端自由正文')"
            )
        }
        conn.close()
        self.assertEqual(before["缺坑的薄线索"]["tier"], None)
        self.assertEqual(before["缺坑的薄线索"]["structured"], 1)
        self.assertEqual(before["缺坑的薄线索"]["gap_count"], 6, "legacy rule counts the six missing sections")
        self.assertEqual(before["完整档的一篇"]["gap_count"], 0)
        self.assertEqual(before["旧客户端自由正文"]["structured"], 0)

        dry = self.ingest.backfill_tiers(dry_run=True)
        self.assertGreaterEqual(dry["documents_scanned"], 2)
        self.assertGreaterEqual(dry["tier_thin"], 1)
        self.assertGreaterEqual(dry["tier_full"], 1)
        self.assertGreaterEqual(dry["gaps_changed"], 1)
        conn = sqlite3.connect(self.db)
        still_null = conn.execute("SELECT COUNT(*) FROM documents WHERE title = '缺坑的薄线索' AND tier IS NULL").fetchone()[0]
        conn.close()
        self.assertEqual(still_null, 1, "a dry run must not write")

        real = self.ingest.backfill_tiers()
        self.assertGreaterEqual(real["documents_scanned"], 2)
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        after = {
            row["title"]: dict(row)
            for row in conn.execute(
                "SELECT title, tier, structured, gap_count, gaps FROM documents "
                "WHERE title IN ('缺坑的薄线索', '完整档的一篇', '旧客户端自由正文')"
            )
        }
        conn.close()
        self.assertEqual(after["缺坑的薄线索"]["tier"], "thin")
        self.assertEqual(after["缺坑的薄线索"]["gap_count"], 1, "thin rule: only the missing pitfall")
        self.assertEqual([gap["key"] for gap in json.loads(after["缺坑的薄线索"]["gaps"])], ["pitfalls"])
        self.assertEqual(after["完整档的一篇"]["tier"], "full")
        self.assertEqual(after["完整档的一篇"]["gap_count"], 0)
        self.assertIsNone(after["旧客户端自由正文"]["tier"], "pre-0.5.3 prose-only documents are not guessed")
        self.assertEqual(after["旧客户端自由正文"]["structured"], 0)
        self.assertEqual(self.ingest.backfill_tiers()["documents_scanned"], 0, "idempotent")

    def test_backfill_uses_the_writer_tier(self):
        status, accepted = self.post(self.document(
            title="补算 gaps 的薄档", body=SIX_SECTIONS, tier="thin",
            steps=["a"], pitfalls=["b"], evidence="c",
        ))
        self.assertEqual(status, 202, accepted)
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE documents SET gaps = NULL, gap_count = NULL WHERE id = ?", (accepted["id"],))
        conn.commit()
        conn.close()
        self.ingest.backfill_gaps()
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT gaps, gap_count FROM documents WHERE id = ?", (accepted["id"],)).fetchone()
        conn.close()
        self.assertEqual(json.loads(row["gaps"]), [], "a thin document with fields present has no gaps, six sections do not apply")
        self.assertEqual(row["gap_count"], 0)


class TestReadSurface(CollectorCase):
    def test_list_carries_the_quality_signals_without_the_body(self):
        payload = self.document(
            title="列表里的质量信号",
            body=SIX_SECTIONS,
            tier="full",
            body_gaps=2,
            conclusion="列表要能看出这篇缺什么。",
            environment=["RDK X5"],
            verified_scope="已实测。",
            record_paths=["CAPTURE.md"],
            steps=["a", "b"],
            pitfalls=["c"],
            gaps=[],
        )
        status, accepted = self.post(payload)
        self.assertEqual(status, 202, accepted)
        status, listing = self.get("/admin/documents", params={"limit": 500})
        self.assertEqual(status, 200)
        item = next(document for document in listing["documents"] if document["id"] == accepted["id"])
        self.assertEqual(item["conclusion"], "列表要能看出这篇缺什么。")
        self.assertEqual(item["environment"], ["RDK X5"])
        self.assertEqual(item["step_count"], 2)
        self.assertEqual(item["pitfall_count"], 1)
        self.assertEqual(item["gap_count"], len(item["gaps"]))
        self.assertEqual(item["gaps"], [])
        self.assertEqual(item["client_gaps"], [])
        self.assertEqual(item["tier"], "full")
        self.assertEqual(item["body_gaps"], 2)
        self.assertEqual(item["captured_at"], "2026-12-13T02:00:00.000Z")
        self.assertEqual(item["structured"], 1)
        self.assertEqual(item["revisions"], 1)
        self.assertIsInstance(item["received_ts"], int)
        # The body stays out of the list tier.
        self.assertNotIn("body", item)
        self.assertEqual(item["body_chars"], len(SIX_SECTIONS))
        self.assertLessEqual(len(item["body_head"]), 400)

    def test_legacy_rows_read_as_null_not_empty(self):
        if not self.legacy_ids:
            self.skipTest("the fixture has no legacy row")
        status, listing = self.get("/admin/documents", params={"limit": 500})
        self.assertEqual(status, 200)
        item = next(document for document in listing["documents"] if document["id"] == self.legacy_ids[0])
        for key in ("conclusion", "environment", "conditions", "verified_scope", "record_paths", "gaps",
                    "client_gaps", "status_downgraded", "tier", "body_gaps", "captured_at"):
            if key == "gaps":
                self.assertTrue(item[key] is None or isinstance(item[key], list), "gaps is null or the backfilled list")
                continue
            self.assertIsNone(item[key], f"{key} must be null on a legacy row")
        self.assertEqual(item["structured"], 0)
        self.assertEqual(item["revisions"], 1)
        self.assertIsInstance(item["received_ts"], int)

    def test_search_reaches_the_structured_fields(self):
        marker = "UNIQUE-SCOPE-MARKER-7f3a"
        status, accepted = self.post(self.document(
            title="正文里没有这个词", body="## 现象\n\n正文只说现象。",
            verified_scope=f"{marker} 已实测。", conclusion="结论也不含那个词。",
        ))
        self.assertEqual(status, 202, accepted)
        status, by_scope = self.get("/admin/documents", params={"q": marker})
        self.assertEqual(status, 200)
        self.assertEqual([document["id"] for document in by_scope["documents"]], [accepted["id"]])
        status, missing = self.get("/admin/documents", params={"q": "definitely-not-present-anywhere"})
        self.assertEqual(status, 200)
        self.assertEqual(missing["count"], 0)

    def test_filters(self):
        status, lacking = self.post(self.document(title="有缺口的一篇", body="## 现象\n\n掉帧。"))
        self.assertEqual(status, 202, lacking)
        status, complete = self.post(self.document(
            title="无缺口的一篇",
            body=SIX_SECTIONS,
            tier="full",
            verified_scope="已实测。",
            record_paths=["CAPTURE.md"],
        ))
        self.assertEqual(status, 202, complete)
        status, no_gaps = self.get("/admin/documents", params={"max_gaps": 0, "limit": 500})
        self.assertEqual(status, 200)
        self.assertTrue(all(document["gap_count"] == 0 for document in no_gaps["documents"]))
        self.assertIn(complete["id"], [document["id"] for document in no_gaps["documents"]])
        self.assertNotIn(lacking["id"], [document["id"] for document in no_gaps["documents"]])
        # A huge max_gaps must still exclude rows the collector never judged.
        status, many = self.get("/admin/documents", params={"max_gaps": 1_000_000, "limit": 500})
        self.assertEqual(status, 200)
        self.assertTrue(all(document["gap_count"] is not None for document in many["documents"]))
        status, structured = self.get("/admin/documents", params={"structured": 1, "limit": 500})
        self.assertTrue(all(document["structured"] == 1 for document in structured["documents"]))
        self.assertIn(complete["id"], [document["id"] for document in structured["documents"]])
        status, legacy = self.get("/admin/documents", params={"structured": 0, "limit": 500})
        self.assertTrue(all(document["structured"] == 0 for document in legacy["documents"]))
        self.assertIn(lacking["id"], [document["id"] for document in legacy["documents"]])
        status, by_status = self.get("/admin/documents", params={"status": "unverified", "limit": 500})
        self.assertTrue(all(document["status"] == "unverified" for document in by_status["documents"]))
        status, bad = self.get("/admin/documents", params={"kind": "nonsense"})
        self.assertEqual(status, 400)

    def test_stats_report_quality_next_to_volume(self):
        status, downgraded = self.post(self.document(
            title="降级的一篇", body="## 结论\n\n没有证据。", tier="full",
            status_downgraded={"from": "verified", "to": "unverified", "reason": "no_evidence"},
        ))
        self.assertEqual(status, 202, downgraded)
        status, marked = self.post(self.document(
            title="带标记的一篇", body="## 结论\n\n还有 [补：] 要补。", tier="full", body_gaps=1,
            status_downgraded={"from": "verified", "to": "unverified", "reason": "marker"},
        ))
        self.assertEqual(status, 202, marked)
        status, thin = self.post(self.document(
            title="薄档的一篇", body="## 结论\n\n薄档。", tier="thin",
            steps=["a"], pitfalls=["b"], evidence="c",
        ))
        self.assertEqual(status, 202, thin)
        status, disagree = self.post(self.document(
            title="客户端 gaps 不一致", body="## 现象\n\n只有一节。", gaps=[],
            verified_scope="已实测。", record_paths=["CAPTURE.md"],
        ))
        self.assertEqual(status, 202, disagree)
        status, agree = self.post(self.document(
            title="客户端 gaps 一致", body=SIX_SECTIONS, tier="full", gaps=[],
            verified_scope="已实测。", record_paths=["CAPTURE.md"],
        ))
        self.assertEqual(status, 202, agree)

        status, stats = self.get("/admin/stats")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(stats["documents"], self.total_before + 5)
        quality = stats["quality"]
        self.assertEqual(quality["structured"] + quality["prose_only"], stats["documents"])
        self.assertEqual(quality["tier_full"] + quality["tier_thin"] + quality["tier_unknown"], stats["documents"])
        self.assertGreaterEqual(quality["tier_full"], 3)
        self.assertGreaterEqual(quality["tier_thin"], 1)
        if not self.external_fixture:
            self.assertGreaterEqual(quality["tier_unknown"], self.total_before)
        self.assertEqual(
            quality["downgraded"],
            quality["downgraded_no_evidence"] + quality["downgraded_marker"] + quality["downgraded_other"],
        )
        self.assertGreaterEqual(quality["downgraded_no_evidence"], 1)
        self.assertGreaterEqual(quality["downgraded_marker"], 1)
        self.assertGreaterEqual(quality["with_body_gaps"], 1)
        self.assertGreaterEqual(quality["body_gaps_total"], 1)
        self.assertIsInstance(quality["average_gaps"], float)
        self.assertIsInstance(quality["average_body_gaps"], float)
        self.assertGreaterEqual(quality["client_gaps_compared"], 2)
        self.assertGreaterEqual(quality["client_gaps_mismatches"], 1)
        self.assertIn("method", stats["by_kind"])
        self.assertIn("verified", stats["by_status"])
        self.assertIsNotNone(stats["first_received"])
        self.assertIsNotNone(stats["last_received"])
        if not self.external_fixture:
            self.assertEqual(stats["first_received"], "2026-12-02T10:00:00+0800")
        self.assertGreater(quality["no_gaps"], 0)

    def test_authentication_is_still_required(self):
        self.assertEqual(self.get("/admin/stats", token=None)[0], 401)
        self.assertEqual(self.get("/admin/stats", token="wrong")[0], 401)

    def test_unknown_admin_routes_and_ids_are_404(self):
        for path in ("/admin/nope", "/admin/documents/", "/admin/documents/not-an-id", "/admin/documents/" + "0" * 32):
            status, payload = self.get(path)
            self.assertEqual(status, 404, path)
            self.assertEqual(payload["error"], "not_found")


class TestSince(CollectorCase):
    """`since` and list order on a database holding only the fixture rows."""

    def fixture_rows(self):
        """(title, received_ts) in list order, straight from the database."""
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        try:
            rows = list(conn.execute(
                "SELECT title, received_ts FROM documents ORDER BY received_ts DESC, rowid DESC"
            ))
        finally:
            conn.close()
        return [(row["title"], row["received_ts"]) for row in rows]

    def expected_titles_since(self, since_ts):
        return [title for title, received_ts in self.fixture_rows() if received_ts >= since_ts]

    def test_list_order_is_newest_received_first(self):
        status, listing = self.get("/admin/documents", params={"limit": 500})
        self.assertEqual(status, 200)
        rows = self.fixture_rows()
        self.assertEqual(self.titles(listing), [title for title, _ in rows])
        self.assertEqual([document["received_ts"] for document in listing["documents"]], [ts for _, ts in rows])
        if not self.external_fixture:
            self.assertEqual(self.titles(listing), ["旧文档丙", "同秒重复", "旧文档乙", "旧文档甲"])
            self.assertEqual([document["received_ts"] for document in listing["documents"]], [TS_F, TS_E, TS_C, TS_B])

    def test_since_filters_by_received_ts_across_timezones(self):
        def ids_for(params, path=None):
            status, payload = self.get(path or "/admin/documents", params=params)
            self.assertEqual(status, 200, payload)
            return self.titles(payload)

        expected_utc = self.expected_titles_since(TS_C)
        if not self.external_fixture:
            self.assertEqual(expected_utc, ["旧文档丙", "同秒重复", "旧文档乙"])
        for value in (
            "2026-12-03T00:00:00Z",
            "2026-12-03T08:00:00+08:00",
            "2026-12-03T00:00:00+0000",
            "2026-12-03T00:00:00",  # no offset -> UTC
            TS_C,
            TS_C * 1000,
        ):
            self.assertEqual(ids_for({"since": value}), expected_utc, f"since={value!r}")
        # An unencoded `+` arrives as a space; it is still the same instant.
        self.assertEqual(ids_for(None, path="/admin/documents?since=2026-12-03T08:00:00+08:00"), expected_utc)
        self.assertEqual(ids_for({"since": "2026-12-04T10:00:00+08:00"}), self.expected_titles_since(TS_E))
        self.assertEqual(ids_for({"since": "2026-12-05T00:00:00+08:00"}), self.expected_titles_since(TS_F))
        self.assertEqual(ids_for({"since": "2026-12-05T00:00:01+08:00"}), [])
        self.assertEqual(ids_for({"since": "2026-12-02T10:00:00+08:00"}), self.expected_titles_since(TS_B))
        if not self.external_fixture:
            self.assertEqual(ids_for({"since": "2026-12-04T10:00:00+08:00"}), ["旧文档丙", "同秒重复"])
            self.assertEqual(ids_for({"since": "2026-12-05T00:00:00+08:00"}), ["旧文档丙"])


class TestQuery(CollectorCase):
    def test_q_escapes_like_wildcards(self):
        status, percent = self.post(self.document(title="percent 100% done"))
        self.assertEqual(status, 202, percent)
        status, x_done = self.post(self.document(title="percent 100X done"))
        self.assertEqual(status, 202, x_done)
        status, underscore = self.post(self.document(title="under_score here"))
        self.assertEqual(status, 202, underscore)
        status, x_score = self.post(self.document(title="underXscore here"))
        self.assertEqual(status, 202, x_score)
        status, backslash = self.post(self.document(title="back\\slash here"))
        self.assertEqual(status, 202, backslash)
        status, x_slash = self.post(self.document(title="backXslash here"))
        self.assertEqual(status, 202, x_slash)

        def found(query):
            status, payload = self.get("/admin/documents", params={"q": query, "limit": 500})
            self.assertEqual(status, 200, payload)
            return {document["title"] for document in payload["documents"]}

        # `%`, `_` and `\` in the query are literals; only the exact title matches.
        self.assertIn("percent 100% done", found("100%"))
        self.assertNotIn("percent 100X done", found("100%"))
        self.assertIn("percent 100% done", found("%"))
        self.assertNotIn("percent 100X done", found("%"))
        self.assertIn("under_score here", found("under_score"))
        self.assertNotIn("underXscore here", found("under_score"))
        self.assertIn("under_score here", found("_"))
        self.assertNotIn("underXscore here", found("_"))
        self.assertIn("back\\slash here", found("back\\slash"))
        self.assertNotIn("backXslash here", found("back\\slash"))
        self.assertIn("percent 100X done", found("100X"))
        self.assertNotIn("percent 100% done", found("100X"))
        self.assertEqual(found("not-present-anywhere"), set())

    def test_q_searches_source_tags_conditions_record_paths(self):
        status, accepted = self.post(self.document(
            title="字段检索的一篇",
            body="正文没有那些标记。",
            source="unique-source-marker",
            tags=["unique-tag-marker"],
            conditions="unique-conditions-marker",
            record_paths=["unique-paths-marker"],
            verified_scope="unique-scope-marker",
            conclusion="unique-conclusion-marker",
            evidence="unique-evidence-marker",
            environment=["unique-environment-marker"],
            steps=["unique-steps-marker"],
            pitfalls=["unique-pitfalls-marker"],
        ))
        self.assertEqual(status, 202, accepted)
        markers = [
            "unique-source-marker", "unique-tag-marker", "unique-conditions-marker", "unique-paths-marker",
            "unique-scope-marker", "unique-conclusion-marker", "unique-evidence-marker",
            "unique-environment-marker", "unique-steps-marker", "unique-pitfalls-marker",
        ]
        for marker in markers:
            status, payload = self.get("/admin/documents", params={"q": marker, "limit": 500})
            self.assertEqual(status, 200, marker)
            self.assertIn(accepted["id"], [document["id"] for document in payload["documents"]], marker)

    def test_strict_query_parameters(self):
        bad = [
            {"limit": "0"}, {"limit": "501"}, {"limit": "abc"}, {"limit": "-1"}, {"limit": "1.5"},
            {"offset": "-1"}, {"offset": "abc"},
            {"max_gaps": "-1"}, {"max_gaps": "abc"}, {"max_gaps": "1.5"},
            {"structured": "2"}, {"structured": "maybe"},
            {"kind": ""}, {"kind": "nonsense"},
            {"status": ""}, {"status": "nonsense"},
            {"since": "not-a-date"}, {"since": "2026-13-01T00:00:00Z"},
            {"since": "2026-12-03T25:00:00Z"}, {"since": "2026-12-03T00:00:00+99:00"},
            {"since": "999999999999999999999999999"},
        ]
        for params in bad:
            status, payload = self.get("/admin/documents", params=params)
            self.assertEqual(status, 400, f"{params!r} should be refused: {payload}")
            self.assertEqual(payload["error"], "bad_request")
        # Blank values are invalid too, not silently defaulted.
        for key in ("limit", "offset", "max_gaps", "structured", "kind", "status", "since"):
            status, payload = self.get("/admin/documents", params={key: ""})
            self.assertEqual(status, 400, f"{key}= should be refused: {payload}")
            self.assertEqual(payload["error"], "bad_request")
        # Valid forms still work.
        for params in (
            {"limit": 500}, {"offset": 0}, {"max_gaps": 0}, {"structured": 1}, {"structured": "1"},
            {"structured": "true"}, {"structured": "yes"}, {"structured": 0}, {"structured": "false"},
            {"structured": "no"}, {"since": TS_C},
        ):
            status, payload = self.get("/admin/documents", params=params)
            self.assertEqual(status, 200, f"{params!r}: {payload}")
        status, payload = self.get("/admin/documents", params={"q": ""})
        self.assertEqual(status, 200, "an empty q lists everything rather than failing")


class TestProtocol(CollectorCase):
    """Connection hygiene and early rejects, exercised over a raw socket."""

    def raw(self, request, half_close=False):
        with socket.create_connection(("127.0.0.1", self.ingest_port), timeout=10) as sock:
            sock.sendall(request)
            if half_close:
                sock.shutdown(socket.SHUT_WR)
            chunks = []
            while True:
                try:
                    chunk = sock.recv(65536)
                except socket.timeout:
                    break
                if not chunk:
                    break
                chunks.append(chunk)
            return b"".join(chunks)

    def parse(self, raw):
        self.assertEqual(raw.count(b"HTTP/1.1 "), 1, f"expected exactly one response, got: {raw[:500]!r}")
        head, _, body = raw.partition(b"\r\n\r\n")
        lines = head.decode("latin-1").split("\r\n")
        status = int(lines[0].split()[1])
        headers = {}
        for line in lines[1:]:
            key, _, value = line.partition(":")
            headers[key.strip().lower()] = value.strip()
        return status, headers, json.loads(body.decode("utf-8"))

    def test_unknown_route_closes_without_reading_the_body(self):
        body = b'{"schema":1}'
        request = (
            b"POST /v1/nope HTTP/1.1\r\nHost: test\r\nContent-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body
            + b"GET /healthz HTTP/1.1\r\nHost: test\r\n\r\n"
        )
        status, headers, payload = self.parse(self.raw(request))
        self.assertEqual(status, 404)
        self.assertEqual(headers.get("connection"), "close")
        self.assertEqual(payload["error"], "not_found")

    def test_oversized_request_closes_before_reading(self):
        too_big = self.ingest.MAX_REQUEST_BYTES + 1
        self.assertEqual(self.ingest.MAX_REQUEST_BYTES, 48 * 1024 * 1024)
        request = (
            b"POST /v1/documents HTTP/1.1\r\nHost: test\r\nContent-Length: " + str(too_big).encode() + b"\r\n\r\n"
        )
        status, headers, payload = self.parse(self.raw(request))
        self.assertEqual(status, 413)
        self.assertEqual(headers.get("connection"), "close")
        self.assertEqual(payload["error"], "payload_too_large")
        self.assertEqual(payload["max_bytes"], self.ingest.MAX_REQUEST_BYTES)

    def test_rate_limited_request_closes_before_reading(self):
        payload = self.document(title="限流的一篇")
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        key = hashlib.sha256(body).hexdigest()
        request = (
            b"POST /v1/documents HTTP/1.1\r\nHost: test\r\n"
            + f"Content-Type: application/json\r\nIdempotency-Key: {key}\r\nX-Content-SHA256: {key}\r\n".encode()
            + f"Content-Length: {len(body)}\r\n\r\n".encode() + body
        )
        original = self.ingest.RATE_LIMIT_PER_WINDOW
        self.ingest.RATE_LIMIT_PER_WINDOW = 0
        try:
            status, headers, result = self.parse(self.raw(request))
        finally:
            self.ingest.RATE_LIMIT_PER_WINDOW = original
        self.assertEqual(status, 429)
        self.assertEqual(headers.get("connection"), "close")
        self.assertEqual(result["error"], "rate_limited")
        self.assertFalse(self.rows_exist("限流的一篇"))

    def test_malformed_content_length_and_empty_body_close(self):
        for header, error in (("Content-Length: abc\r\n", "invalid_content_length"), ("Content-Length: 0\r\n", "empty_body")):
            request = (
                b"POST /v1/documents HTTP/1.1\r\nHost: test\r\n" + header.encode() + b"\r\n"
            )
            status, headers, result = self.parse(self.raw(request))
            self.assertEqual(status, 400, header)
            self.assertEqual(headers.get("connection"), "close")
            self.assertEqual(result["error"], error)

    def test_incomplete_body_is_rejected(self):
        request = (
            b"POST /v1/documents HTTP/1.1\r\nHost: test\r\nContent-Length: 100\r\n\r\n{\"schema\":1}"
        )
        status, headers, result = self.parse(self.raw(request, half_close=True))
        self.assertEqual(status, 400)
        self.assertEqual(headers.get("connection"), "close")
        self.assertEqual(result["error"], "incomplete_body")

    def test_normal_responses_keep_the_connection_alive(self):
        payload = self.document(title="长连接的一篇")
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        key = hashlib.sha256(body).hexdigest()
        connection = http.client.HTTPConnection("127.0.0.1", self.ingest_port, timeout=10)
        try:
            connection.request("GET", "/healthz")
            first = connection.getresponse()
            self.assertEqual(first.status, 200)
            self.assertEqual(json.loads(first.read()), {"ok": True})
            connection.request(
                "POST", "/v1/documents", body=body,
                headers={"Content-Type": "application/json", "Idempotency-Key": key, "X-Content-SHA256": key},
            )
            second = connection.getresponse()
            response_body = second.read()
            self.assertEqual(second.status, 202, response_body)
            self.assertFalse(second.will_close)
            self.assertEqual(json.loads(response_body)["revision"], False)
        finally:
            connection.close()
        self.assertTrue(self.rows_exist("长连接的一篇"))

    def rows_exist(self, title):
        conn = sqlite3.connect(self.db)
        try:
            return conn.execute("SELECT COUNT(*) FROM documents WHERE title = ?", (title,)).fetchone()[0] > 0
        finally:
            conn.close()


class TestReadToken(CollectorCase):
    """read-token.py: issue/list/revoke, and the store the running handler reads."""

    def run_token(self, *args, tokens_path=None):
        env = dict(os.environ)
        env["DDC_KNOWLEDGE_DIR"] = self.dir
        env["DDC_KNOWLEDGE_READ_TOKENS"] = tokens_path or self.tokens
        return subprocess.run(
            [sys.executable, os.path.join(HERE, "read-token.py"), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )

    def test_issue_list_revoke_round_trip(self):
        path = os.path.join(self.dir, "cli-tokens.json")
        empty = self.run_token("list", tokens_path=path)
        self.assertEqual(empty.returncode, 0, empty.stderr)
        self.assertIn("no tokens", empty.stdout)

        issued = self.run_token("issue", "alice", tokens_path=path)
        self.assertEqual(issued.returncode, 0, issued.stderr)
        token = issued.stdout.strip()
        self.assertGreaterEqual(len(token), 32)
        self.assertIn("label=alice", issued.stderr)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        with open(path, encoding="utf-8") as handle:
            raw = handle.read()
        self.assertNotIn(token, raw, "the token must never be written to disk")
        stored = json.loads(raw)["tokens"]
        digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
        self.assertIn(digest, stored)
        self.assertEqual(stored[digest]["label"], "alice")

        duplicate = self.run_token("issue", "alice", tokens_path=path)
        self.assertNotEqual(duplicate.returncode, 0)
        self.assertIn("already exists", duplicate.stderr)

        listed = self.run_token("list", tokens_path=path)
        self.assertEqual(listed.returncode, 0)
        self.assertIn("alice", listed.stdout)

        revoked = self.run_token("revoke", "alice", tokens_path=path)
        self.assertEqual(revoked.returncode, 0, revoked.stderr)
        self.assertIn("revoked 1", revoked.stdout)
        with open(path, encoding="utf-8") as token_file:
            self.assertEqual(json.load(token_file)["tokens"], {})

        again = self.run_token("revoke", "alice", tokens_path=path)
        self.assertNotEqual(again.returncode, 0)
        self.assertIn("no token labelled", again.stderr)

    def test_issued_token_authorizes_until_revoked(self):
        issued = self.run_token("issue", "suite")
        self.assertEqual(issued.returncode, 0, issued.stderr)
        token = issued.stdout.strip()
        self.assertEqual(self.get("/admin/stats", token=token)[0], 200)
        revoked = self.run_token("revoke", "suite")
        self.assertEqual(revoked.returncode, 0, revoked.stderr)
        self.assertEqual(self.get("/admin/stats", token=token)[0], 401)
        self.assertEqual(self.get("/admin/stats", token=TEST_TOKEN)[0], 200)


@unittest.skipUnless(os.name == "posix", "deploy.sh requires a POSIX shell")
class TestDeploy(unittest.TestCase):
    """Run the deploy script with a private PATH and a temporary host."""

    def setUp(self):
        from pathlib import Path

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.host = Path(temp.name)
        self.db = self.host / "knowledge.db"
        self.backup = self.host / "knowledge.db.bak-test"
        self.db.touch()
        (self.host / "ingest.py").write_text("previous")
        script = Path(HERE, "deploy.sh").read_text()
        for path in ("/opt/ddc-knowledge", "/data/ddc-knowledge", "/tmp"):
            script = script.replace(path, ".")
        (self.host / "deploy.sh").write_text(script)

        for cmd in ("sh", "dirname", "cp", "grep", "sed"):
            (self.host / cmd).symlink_to(shutil.which(cmd))
        (self.host / "python3").symlink_to(sys.executable)
        commands = {
            "date": "echo test",
            "scp": ":",
            "sleep": ":",
            # OpenSSH joins the command arguments and the remote shell parses them again.
            "ssh": 'shift; unset PUBLIC_HEALTH_URL; exec sh -c "$*"',
            "sudo": """case "$1" in
                cp|python3) exec "$@" ;;
                install|systemctl) echo "$@" >> changes ;;
                rm) : ;;
                *) exit 1 ;;
            esac""",
            "curl": """for url do :; done
                echo "$url" >> probes
                echo '{"ok":true}'""",
        }
        for cmd, body in commands.items():
            stub = self.host / cmd
            stub.write_text("#!/bin/sh\n" + body + "\n")
            stub.chmod(0o700)

    def deploy(self, url=None):
        env = {"PATH": str(self.host)}
        if url is not None:
            env["PUBLIC_HEALTH_URL"] = url
        return subprocess.run(
            ["/bin/sh", "deploy.sh", "test-host"], cwd=self.host, env=env,
            capture_output=True, text=True, timeout=15,
        )

    def test_public_probe_is_optional(self):
        run = self.deploy()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual((self.host / "probes").read_text().splitlines(), ["http://127.0.0.1:4194/healthz"])

    def test_public_probe_preserves_literal_query(self):
        url = "https://example.invalid/healthz?name=O'Brien&tag=$(printf changed)"
        run = self.deploy(url)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual((self.host / "probes").read_text().splitlines(), ["http://127.0.0.1:4194/healthz", url])

    def test_backup_includes_committed_receipts_while_reader_pins_wal(self):
        writer = sqlite3.connect(self.db, isolation_level=None)
        self.addCleanup(writer.close)
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("CREATE TABLE document_receipts(raw_body BLOB)")
        writer.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        reader = sqlite3.connect(self.db)
        self.addCleanup(reader.close)
        reader.execute("BEGIN")
        self.assertEqual(reader.execute("SELECT * FROM document_receipts").fetchall(), [])
        writer.execute("INSERT INTO document_receipts VALUES (?)", (b"committed",))

        run = self.deploy()
        self.assertEqual(run.returncode, 0, run.stderr)
        snapshot = sqlite3.connect(self.backup.as_uri() + "?mode=ro&immutable=1", uri=True)
        self.addCleanup(snapshot.close)
        self.assertEqual(snapshot.execute("SELECT * FROM document_receipts").fetchall(), [(b"committed",)])

    def test_missing_database_stops_before_install_or_restart(self):
        self.db.unlink()
        run = self.deploy()
        self.assertNotEqual(run.returncode, 0)
        self.assertFalse(self.db.exists())
        self.assertFalse((self.host / "changes").exists())

    def test_existing_backup_is_never_replaced(self):
        self.backup.write_bytes(b"previous backup")
        run = self.deploy()
        self.assertNotEqual(run.returncode, 0)
        self.assertEqual(self.backup.read_bytes(), b"previous backup")
        self.assertFalse((self.host / "changes").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
