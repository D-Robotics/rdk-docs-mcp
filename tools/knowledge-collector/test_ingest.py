#!/usr/bin/env python3
"""Tests for the structured-payload release of the knowledge collector.

Written against a real snapshot of the production database, so the migration is
exercised on rows that predate the new columns, and the read surface is checked
against documents whose structured fields are genuinely absent.

Run:  python3 test_ingest.py
"""
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

SNAPSHOT = os.environ.get("SNAPSHOT", "/tmp/knowledge-snapshot.db")
TOKENS = os.environ.get("TOKENS", "/tmp/read-tokens.json")
# Pull a real token out of the file before the module reads it, so the tests can
# authenticate against a server whose token store they also control.
with open(TOKENS, encoding="utf-8") as handle:
    _tokens = json.load(handle)["tokens"]
TEST_TOKEN = "test-token-for-the-suite"
_tokens[__import__("hashlib").sha256(TEST_TOKEN.encode()).hexdigest()] = {"label": "test", "created": "now"}


def serve(port, handler):
    """A server whose socket is free for the next test class to bind."""
    from http.server import ThreadingHTTPServer

    class Reusable(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    return Reusable(("127.0.0.1", port), handler)


class CollectorCase(unittest.TestCase):
    """Boots the real handlers on ephemeral ports against a copy of the snapshot."""

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="collector-test-")
        cls.db = os.path.join(cls.dir, "knowledge.db")
        if os.path.exists(SNAPSHOT):
            shutil.copy(SNAPSHOT, cls.db)
        cls.tokens = os.path.join(cls.dir, "read-tokens.json")
        with open(cls.tokens, "w", encoding="utf-8") as handle:
            json.dump({"schema": 1, "tokens": _tokens}, handle)

        os.environ["DDC_KNOWLEDGE_DIR"] = cls.dir
        os.environ["DDC_KNOWLEDGE_READ_TOKENS"] = cls.tokens
        os.environ["DDC_KNOWLEDGE_INGEST_PORT"] = "14194"
        os.environ["DDC_KNOWLEDGE_ADMIN_PORT"] = "14195"
        import ingest
        # Rebind the module-level paths to this sandbox before it opens anything.
        ingest.DATA_DIR = cls.dir
        ingest.DB_PATH = cls.db
        ingest.READ_TOKENS_PATH = cls.tokens
        ingest.RATE_LIMIT_PER_WINDOW = 10_000
        cls.ingest = ingest

        # Remember what the snapshot held, before the migration touches it.
        raw = sqlite3.connect(cls.db)
        raw.row_factory = sqlite3.Row
        cls.columns_before = {row["name"] for row in raw.execute("PRAGMA table_info(documents)")}
        cls.legacy_ids = [row["id"] for row in raw.execute("SELECT id FROM documents ORDER BY received_at LIMIT 3")]
        cls.total_before = raw.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
        raw.close()

        ingest.init_db()

        cls.ingest_server = serve(14194, ingest.IngestHandler)
        cls.admin_server = serve(14195, ingest.AdminHandler)
        for server in (cls.ingest_server, cls.admin_server):
            threading.Thread(target=server.serve_forever, daemon=True).start()
        time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        cls.ingest_server.shutdown()
        cls.admin_server.shutdown()
        cls.ingest_server.server_close()
        cls.admin_server.server_close()
        shutil.rmtree(cls.dir, ignore_errors=True)

    # -- helpers ----------------------------------------------------------
    def post(self, payload, idempotency_key=None, content_hash=None):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        key = idempotency_key or __import__("hashlib").sha256(body + str(time.time_ns()).encode()).hexdigest()
        digest = content_hash or __import__("hashlib").sha256(body).hexdigest()
        request = urllib.request.Request(
            "http://127.0.0.1:14194/v1/documents",
            data=body,
            method="POST",
            headers={"Content-Type": "application/json", "Idempotency-Key": key, "X-Content-SHA256": digest},
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def get(self, path, token=TEST_TOKEN):
        request = urllib.request.Request(f"http://127.0.0.1:14195{path}")
        if token:
            request.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def document(self, **overrides):
        base = {
            "schema": 1,
            "install_id": "11111111-2222-3333-4444-555555555555",
            "server_version": "0.7.1",
            "captured_at": "2026-12-13T02:00:00.000Z",
            "kind": "method",
            "title": "结构化字段的写入与回读",
            "status": "verified",
            "date": "2026-12-13",
            "tags": ["x5", "camera"],
            "body": "## 结论\n\n采集侧带宽不足。",
            "attachments": [],
        }
        base.update(overrides)
        return base


class TestMigration(CollectorCase):
    def test_columns_are_added_to_an_existing_database(self):
        added = {"conclusion", "environment", "conditions", "steps", "evidence", "pitfalls", "verified_scope",
                 "record_paths", "gaps", "status_downgraded", "gap_count", "structured"}
        self.assertEqual(added & self.columns_before, set(), "the snapshot must predate the new columns")

        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        now = {row["name"] for row in conn.execute("PRAGMA table_info(documents)")}
        conn.close()
        self.assertTrue(added <= now, f"missing columns: {added - now}")

    def test_existing_documents_are_untouched_and_read_as_unstructured(self):
        if self.total_before == 0:
            self.skipTest("no snapshot to migrate")
        status, payload = self.get(f"/admin/documents/{self.legacy_ids[0]}")
        self.assertEqual(status, 200)
        # A row written before this release has no structured value at all:
        # None, never "" and never [].
        self.assertIsNone(payload["conclusion"])
        self.assertIsNone(payload["environment"])
        self.assertIsNone(payload["steps"])
        self.assertIsNone(payload["gaps"])
        self.assertEqual(payload["structured"], 0)
        self.assertTrue(payload["body"])

    def test_init_db_is_idempotent(self):
        self.ingest.init_db()
        self.ingest.init_db()
        conn = sqlite3.connect(self.db)
        count = conn.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
        conn.close()
        self.assertEqual(count, self.total_before)


class TestWrite(CollectorCase):
    def test_stores_every_structured_field(self):
        status, payload = self.post(self.document(
            conclusion="采集侧 CSI 带宽不足，不是推理侧。",
            environment=["RDK S600", "Ubuntu 24.04"],
            conditions="1080p30 输入",
            steps=["v4l2-ctl --stream-mmap --stream-count=30"],
            evidence="/data/logs/camera.log 里 18fps。",
            pitfalls=["先插相机再上电会枚举失败"],
            verified_scope="采集侧已实测，推理侧未验证。",
            record_paths=["CAPTURE.md"],
            status_downgraded={"from": "verified", "to": "unverified", "reason": "no_evidence"},
        ))
        self.assertEqual(status, 202, payload)
        document_id = payload["id"]

        status, full = self.get(f"/admin/documents/{document_id}")
        self.assertEqual(status, 200)
        self.assertEqual(full["conclusion"], "采集侧 CSI 带宽不足，不是推理侧。")
        self.assertEqual(full["environment"], ["RDK S600", "Ubuntu 24.04"])
        self.assertEqual(full["conditions"], "1080p30 输入")
        self.assertEqual(full["steps"], ["v4l2-ctl --stream-mmap --stream-count=30"])
        self.assertEqual(full["evidence"], "/data/logs/camera.log 里 18fps。")
        self.assertEqual(full["pitfalls"], ["先插相机再上电会枚举失败"])
        self.assertEqual(full["verified_scope"], "采集侧已实测，推理侧未验证。")
        self.assertEqual(full["record_paths"], ["CAPTURE.md"])
        self.assertEqual(full["status_downgraded"], {"from": "verified", "to": "unverified", "reason": "no_evidence"})
        self.assertEqual(full["structured"], 1)

    def test_a_document_without_the_new_fields_still_stores(self):
        status, payload = self.post(self.document(title="旧客户端发来的文档", body="只有正文的一段话。"))
        self.assertEqual(status, 202, payload)
        status, full = self.get(f"/admin/documents/{payload['id']}")
        self.assertEqual(full["structured"], 0)
        self.assertIsNone(full["conclusion"])
        self.assertEqual(full["body"], "只有正文的一段话。")

    def test_idempotency_still_wins(self):
        first = self.post(self.document(title="幂等的一篇"), idempotency_key="a" * 64, content_hash="b" * 64)
        second = self.post(self.document(title="幂等的一篇"), idempotency_key="a" * 64, content_hash="b" * 64)
        self.assertEqual(first[0], 202)
        self.assertEqual(second[0], 202)
        self.assertTrue(second[1]["duplicate"])
        self.assertEqual(first[1]["id"], second[1]["id"])

    def test_rejects_a_malformed_structured_field(self):
        for overrides, needle in [
            ({"environment": "RDK X5"}, "environment"),
            ({"environment": ["x"] * 21}, "environment"),
            ({"steps": [1, 2]}, "steps"),
            ({"evidence": "x" * 20_001}, "evidence"),
            ({"verified_scope": "x" * 2_001}, "verified_scope"),
            ({"gaps": [{"key": "Not A Key", "label": "x"}]}, "gap key"),
            ({"gaps": [{"key": "ok", "label": ""}]}, "gap label"),
            ({"status_downgraded": {"from": "verified", "to": "nonsense", "reason": "x"}}, "from/to"),
            ({"status_downgraded": {"from": "verified", "to": "unverified", "reason": ""}}, "reason"),
        ]:
            status, payload = self.post(self.document(title=f"坏字段 {needle}", **overrides))
            self.assertEqual(status, 400, f"{overrides} should have been refused")
            self.assertEqual(payload["error"], "invalid_document")
            self.assertIn(needle, payload["message"])

    def test_accepts_clamped_boundaries(self):
        status, payload = self.post(self.document(
            title="边界值",
            environment=["x" * 200] * 20,
            steps=["y" * 8_000] * 30,
            pitfalls=["z" * 2_000] * 20,
            record_paths=["p" * 300] * 10,
            evidence="e" * 20_000,
            conclusion="c" * 4_000,
            verified_scope="s" * 2_000,
        ))
        self.assertEqual(status, 202, payload)


class TestServerSideGaps(CollectorCase):
    def test_a_body_without_the_six_sections_is_reported_incomplete(self):
        status, payload = self.post(self.document(
            title="只有两节的正文",
            body="## 现象\n\n掉帧。\n\n## 处理\n\n换线。",
            verified_scope="已实测。",
            record_paths=["CAPTURE.md"],
            conclusion="掉帧是采集侧。",
        ))
        self.assertEqual(status, 202)
        _, full = self.get(f"/admin/documents/{payload['id']}")
        keys = [gap["key"] for gap in full["gaps"]]
        self.assertEqual(keys, ["decision_order", "command_output", "misjudgement", "reasons", "fallback", "troubleshooting"])
        self.assertEqual(full["gap_count"], 6)

    def test_a_complete_document_has_no_gaps(self):
        body = (
            "## 决策与判定顺序\n\n先看 A。\n\n## 命令与期望输出\n\n```sh\nprobe\n```\n\n期望输出 OK。\n\n"
            "## 误判反例\n\n无。\n\n## 理由与注意\n\n无。\n\n## 兜底与局限\n\n无。\n\n## 故障速查\n\n不适用：没有失败路径。"
        )
        status, payload = self.post(self.document(
            title="完整的一篇", body=body, verified_scope="已实测。", record_paths=["CAPTURE.md"]
        ))
        self.assertEqual(status, 202)
        _, full = self.get(f"/admin/documents/{payload['id']}")
        self.assertEqual(full["gaps"], [])
        self.assertEqual(full["gap_count"], 0)

    def test_the_server_judges_a_client_that_sends_no_gaps(self):
        """The gap list in the payload is the writer's; the server keeps its own."""
        status, payload = self.post(self.document(
            title="客户端声称没有缺口", body="## 现象\n\n掉帧。", gaps=[], verified_scope="已实测。", record_paths=["CAPTURE.md"],
        ))
        self.assertEqual(status, 202)
        _, full = self.get(f"/admin/documents/{payload['id']}")
        self.assertGreater(full["gap_count"], 0)

    def test_a_thin_document_is_held_to_the_fields_it_left_out(self):
        status, payload = self.post(self.document(title="薄线索", body=""))
        self.assertEqual(status, 400, "a document with an empty body is refused, as before")

    def test_a_field_only_document_reports_the_missing_fields(self):
        status, payload = self.post(self.document(
            title="只有字段的薄线索", body="有正文但是字段少", conclusion="够长的结论内容在这里。", verified_scope="已实测。",
        ))
        self.assertEqual(status, 202)
        _, full = self.get(f"/admin/documents/{payload['id']}")
        keys = [gap["key"] for gap in full["gaps"]]
        self.assertIn("decision_order", keys)
        self.assertNotIn("verified_scope", keys)


class TestReadSurface(CollectorCase):
    def test_list_carries_the_quality_signals_without_the_body(self):
        status, payload = self.post(self.document(
            title="列表里的质量信号",
            conclusion="列表要能看出这篇缺什么。",
            environment=["RDK X5"],
            verified_scope="已实测。",
            record_paths=["CAPTURE.md"],
            steps=["a", "b"],
            pitfalls=["c"],
        ))
        self.assertEqual(status, 202)
        status, listing = self.get("/admin/documents?limit=5")
        self.assertEqual(status, 200)
        item = next(d for d in listing["documents"] if d["id"] == payload["id"])
        self.assertEqual(item["conclusion"], "列表要能看出这篇缺什么。")
        self.assertEqual(item["environment"], ["RDK X5"])
        self.assertEqual(item["step_count"], 2)
        self.assertEqual(item["pitfall_count"], 1)
        self.assertEqual(item["gap_count"], len(item["gaps"]))
        self.assertEqual(item["structured"], 1)
        # The body stays out of the list tier.
        self.assertNotIn("body", item)
        self.assertLessEqual(len(item["body_head"]), 400)

    def test_search_reaches_the_structured_fields(self):
        marker = "UNIQUE-SCOPE-MARKER-7f3a"
        self.post(self.document(
            title="正文里没有这个词", body="## 现象\n\n正文只说现象。",
            verified_scope=f"{marker} 已实测。", conclusion="结论也不含那个词。",
        ))
        _, by_scope = self.get(f"/admin/documents?q={marker}")
        self.assertGreaterEqual(by_scope["count"], 1)
        _, missing = self.get("/admin/documents?q=definitely-not-present-anywhere")
        self.assertEqual(missing["count"], 0)

    def test_filters(self):
        self.post(self.document(title="有缺口的一篇", body="## 现象\n\n掉帧。"))
        self.post(self.document(
            title="无缺口的一篇",
            body="## 决策与判定顺序\n\nA\n\n## 命令与期望输出\n\n```sh\nx\n```\n\n## 误判反例\n\nA\n\n"
                 "## 理由与注意\n\nA\n\n## 兜底与局限\n\nA\n\n## 故障速查\n\n不适用。",
            verified_scope="已实测。", record_paths=["CAPTURE.md"],
        ))
        _, no_gaps = self.get("/admin/documents?max_gaps=0&limit=100")
        self.assertTrue(all(document["gap_count"] == 0 for document in no_gaps["documents"]))
        self.assertGreaterEqual(no_gaps["count"], 1)
        _, structured = self.get("/admin/documents?structured=1&limit=100")
        self.assertTrue(all(document["structured"] == 1 for document in structured["documents"]))
        _, legacy = self.get("/admin/documents?structured=0&limit=100")
        self.assertTrue(all(document["structured"] == 0 for document in legacy["documents"]))
        _, by_status = self.get("/admin/documents?status=unverified&limit=100")
        self.assertTrue(all(document["status"] == "unverified" for document in by_status["documents"]))
        status, bad = self.get("/admin/documents?kind=nonsense")
        self.assertEqual(status, 400)

    def test_stats_report_quality_next_to_volume(self):
        status, stats = self.get("/admin/stats")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(stats["documents"], self.total_before)
        quality = stats["quality"]
        self.assertEqual(quality["structured"] + quality["prose_only"], stats["documents"])
        self.assertGreaterEqual(quality["no_gaps"], 0)
        self.assertGreaterEqual(quality["downgraded"], 0)
        self.assertIsInstance(quality["average_gaps"], float)
        self.assertIn("verified", stats["by_status"])
        # The snapshot's documents predate the structured payload, so they must
        # all land in prose_only rather than being counted as complete.
        self.assertGreater(quality["prose_only"], 0)

    def test_authentication_is_still_required(self):
        self.assertEqual(self.get("/admin/stats", token=None)[0], 401)
        self.assertEqual(self.get("/admin/stats", token="wrong")[0], 401)



class TestBackfill(CollectorCase):
    def test_backfill_fills_the_gap_verdict_without_touching_the_writer_fields(self):
        # The snapshot's rows predate the gap columns being populated.
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        before = conn.execute("SELECT COUNT(*) FROM documents WHERE gap_count IS NULL").fetchone()[0]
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
        row = conn.execute("SELECT gaps, gap_count, structured, body FROM documents WHERE id = ?", (self.legacy_ids[0],)).fetchone()
        conn.close()
        self.assertEqual(remaining, 0)
        self.assertIsNotNone(row["gaps"])
        self.assertEqual(len(json.loads(row["gaps"])), row["gap_count"])
        # The verdict is real, not a placeholder: a legacy body without the six
        # sections is reported as missing them.
        self.assertGreater(row["gap_count"], 0)
        # Backfilling does not claim the writer sent structured fields.
        self.assertEqual(row["structured"], 0)
        # And the body is byte-identical to what was there before.
        original = sqlite3.connect(SNAPSHOT)
        original_body = original.execute("SELECT body FROM documents WHERE id = ?", (self.legacy_ids[0],)).fetchone()[0]
        original.close()
        self.assertEqual(row["body"], original_body)

    def test_backfill_is_idempotent(self):
        self.ingest.backfill_gaps()
        second = self.ingest.backfill_gaps()
        self.assertEqual(second["documents"], 0)

if __name__ == "__main__":
    unittest.main(verbosity=2)
