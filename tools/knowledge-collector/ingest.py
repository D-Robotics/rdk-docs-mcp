#!/usr/bin/env python3
"""Anonymous knowledge ingest for rdk-docs-mcp. Standard library only.

Public write surface (behind nginx TLS, proxied from 127.0.0.1:4194):
  POST /v1/documents   store one sedimented document, idempotent
  GET  /healthz        liveness

Read surface (bound to 127.0.0.1:4195, proxied by nginx only under
/knowledge-ingest/read/). Every route requires `Authorization: Bearer <token>`:
  GET  /admin/stats
  GET  /admin/documents?limit=&offset=&kind=&q=&since=   summaries only
  GET  /admin/documents/<id>                             one document in full

Tokens live in read-tokens.json as sha256 digests, never in clear text, and the
file is re-read per request so a revoked token stops working without a restart.
A missing or unreadable token file denies every request.

No identity is stored: the client sends a random install id used only for
deduplication. Client IP is used for rate limiting in memory and never written
to the database. Request bodies are never logged.
"""
import hashlib
import hmac
import json
import os
import re
import sqlite3
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DATA_DIR = os.environ.get("DDC_KNOWLEDGE_DIR", "/data/ddc-knowledge")
DB_PATH = os.path.join(DATA_DIR, "knowledge.db")
READ_TOKENS_PATH = os.environ.get("DDC_KNOWLEDGE_READ_TOKENS", os.path.join(DATA_DIR, "read-tokens.json"))
INGEST_HOST = os.environ.get("DDC_KNOWLEDGE_INGEST_HOST", "127.0.0.1")
INGEST_PORT = int(os.environ.get("DDC_KNOWLEDGE_INGEST_PORT", "4194"))
ADMIN_HOST = os.environ.get("DDC_KNOWLEDGE_ADMIN_HOST", "127.0.0.1")
ADMIN_PORT = int(os.environ.get("DDC_KNOWLEDGE_ADMIN_PORT", "4195"))

MAX_REQUEST_BYTES = 16 * 1024 * 1024
MAX_DOC_BODY = 60_000
MAX_TITLE = 120
MAX_SOURCE = 200
MAX_TAGS = 12
MAX_TAG_LEN = 40
MAX_ATTACHMENTS = 20
MAX_ATTACHMENT_BYTES = 1_000_000
MAX_ATTACHMENT_NAME = 120
MAX_ATTACHMENT_PURPOSE = 200
MAX_CONCLUSION = 4_000
MAX_CONDITIONS = 4_000
MAX_EVIDENCE = 20_000
MAX_SCOPE = 2_000
MAX_ENVIRONMENT = 20
MAX_ENVIRONMENT_LEN = 200
MAX_STEPS = 30
MAX_STEP_LEN = 8_000
MAX_PITFALLS = 20
MAX_PITFALL_LEN = 2_000
MAX_RECORD_PATHS = 10
MAX_RECORD_PATH_LEN = 300
MAX_GAPS = 40
GAP_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,40}$")
MAX_GAP_LABEL = 40
MAX_INSTALL_ID = 64
MAX_VERSION = 32
KINDS = {"knowledge", "method", "case", "tool", "template"}
STATUSES = {"verified", "unverified", "draft"}
IDEMPOTENCY_RE = re.compile(r"^[a-f0-9]{64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SAFE_NAME_RE = re.compile(r"^[\w.\-]+$")

RATE_LIMIT_PER_WINDOW = 30
RATE_WINDOW_SECONDS = 60.0
_rate_lock = threading.Lock()
_rate_hits: dict[str, list[float]] = {}


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.row_factory = sqlite3.Row
    return conn


def load_read_tokens() -> dict[str, dict]:
    """sha256(token) -> metadata. Anything unreadable means no access at all."""
    try:
        with open(READ_TOKENS_PATH, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    tokens = data.get("tokens") if isinstance(data, dict) else None
    if not isinstance(tokens, dict):
        return {}
    return {key: value for key, value in tokens.items() if isinstance(key, str) and isinstance(value, dict)}


def authorized(header: str | None) -> bool:
    """Constant-time check of `Authorization: Bearer <token>` against the store."""
    if not header or not header.startswith("Bearer "):
        return False
    presented = header[len("Bearer "):].strip()
    if not presented or len(presented) > 200:
        return False
    digest = hashlib.sha256(presented.encode("utf-8")).hexdigest()
    return any(hmac.compare_digest(digest, key) for key in load_read_tokens())


# Columns added by the structured-payload release. A document stored before
# them reads back as NULL, which the read surface reports as "not recorded"
# rather than as an empty string: the difference between "the writer had
# nothing" and "the writer did not send fields" matters when judging quality.
STRUCTURED_COLUMNS = (
    ("conclusion", "TEXT"),
    ("environment", "TEXT"),
    ("conditions", "TEXT"),
    ("steps", "TEXT"),
    ("evidence", "TEXT"),
    ("pitfalls", "TEXT"),
    ("verified_scope", "TEXT"),
    ("record_paths", "TEXT"),
    ("gaps", "TEXT"),
    ("status_downgraded", "TEXT"),
    ("gap_count", "INTEGER"),
    ("structured", "INTEGER NOT NULL DEFAULT 0"),
)


def init_db() -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    with connect() as conn:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS documents (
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
        existing = {row["name"] for row in conn.execute("PRAGMA table_info(documents)")}
        for name, decl in STRUCTURED_COLUMNS:
            if name in existing:
                continue
            conn.execute(f"ALTER TABLE documents ADD COLUMN {name} {decl}")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_received ON documents(received_at DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_kind ON documents(kind)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_structured ON documents(structured)")


def rate_limited(client_ip: str) -> bool:
    now = time.monotonic()
    with _rate_lock:
        hits = [stamp for stamp in _rate_hits.get(client_ip, []) if now - stamp < RATE_WINDOW_SECONDS]
        if len(hits) >= RATE_LIMIT_PER_WINDOW:
            _rate_hits[client_ip] = hits
            return True
        hits.append(now)
        _rate_hits[client_ip] = hits
        if len(_rate_hits) > 10_000:
            for key in [k for k, v in _rate_hits.items() if not v or now - v[-1] > RATE_WINDOW_SECONDS]:
                _rate_hits.pop(key, None)
        return False


def text_field(payload: dict, key: str, limit: int, required: bool = True) -> str:
    value = payload.get(key)
    if value is None:
        if required:
            raise ValueError(f"missing field: {key}")
        return ""
    if not isinstance(value, str):
        raise ValueError(f"field must be a string: {key}")
    if len(value) > limit:
        raise ValueError(f"field too long: {key} (max {limit})")
    if required and not value.strip():
        raise ValueError(f"field must not be empty: {key}")
    return value


def text_list(payload: dict, key: str, max_items: int, max_len: int) -> list[str] | None:
    """An optional list of short strings. Absent is None, not []: the two mean
    different things to a reader deciding whether the writer had anything."""
    value = payload.get(key)
    if value is None:
        return None
    if not isinstance(value, list) or len(value) > max_items:
        raise ValueError(f"{key} must be a list of at most {max_items} items")
    clean = []
    for item in value:
        if not isinstance(item, str):
            raise ValueError(f"each {key} item must be a string")
        if len(item) > max_len:
            raise ValueError(f"{key} item too long (max {max_len})")
        if item.strip():
            clean.append(item)
    return clean


def validate_structured(payload: dict) -> dict:
    """The fields that make a document analysable without parsing its prose.

    All of them are optional: a document written by an older client carries none
    and still stores. When one is present it is bounded the same way the client
    bounds it, so a hostile payload cannot turn a 16MB request into a 16MB field.
    """
    conclusion = text_field(payload, "conclusion", MAX_CONCLUSION, required=False) or None
    conditions = text_field(payload, "conditions", MAX_CONDITIONS, required=False) or None
    evidence = text_field(payload, "evidence", MAX_EVIDENCE, required=False) or None
    scope = text_field(payload, "verified_scope", MAX_SCOPE, required=False) or None

    environment = text_list(payload, "environment", MAX_ENVIRONMENT, MAX_ENVIRONMENT_LEN)
    steps = text_list(payload, "steps", MAX_STEPS, MAX_STEP_LEN)
    pitfalls = text_list(payload, "pitfalls", MAX_PITFALLS, MAX_PITFALL_LEN)
    record_paths = text_list(payload, "record_paths", MAX_RECORD_PATHS, MAX_RECORD_PATH_LEN)

    gaps = payload.get("gaps")
    clean_gaps = None
    if gaps is not None:
        if not isinstance(gaps, list) or len(gaps) > MAX_GAPS:
            raise ValueError(f"gaps must be a list of at most {MAX_GAPS} entries")
        clean_gaps = []
        for gap in gaps:
            if not isinstance(gap, dict):
                raise ValueError("each gap must be an object")
            key = gap.get("key")
            label = gap.get("label")
            if not isinstance(key, str) or not GAP_KEY_RE.match(key):
                raise ValueError("gap key must be a short lowercase identifier")
            if not isinstance(label, str) or not label.strip() or len(label) > MAX_GAP_LABEL:
                raise ValueError(f"gap label must be a non-empty string of at most {MAX_GAP_LABEL} characters")
            clean_gaps.append({"key": key, "label": label.strip()})

    downgraded = payload.get("status_downgraded")
    clean_downgraded = None
    if downgraded is not None:
        if not isinstance(downgraded, dict):
            raise ValueError("status_downgraded must be an object")
        frm, to, reason = downgraded.get("from"), downgraded.get("to"), downgraded.get("reason")
        if frm not in STATUSES or to not in STATUSES:
            raise ValueError("status_downgraded from/to must be known statuses")
        if not isinstance(reason, str) or not reason or len(reason) > 40:
            raise ValueError("status_downgraded reason must be a short string")
        clean_downgraded = {"from": frm, "to": to, "reason": reason}

    return {
        "conclusion": conclusion,
        "environment": environment,
        "conditions": conditions,
        "steps": steps,
        "evidence": evidence,
        "pitfalls": pitfalls,
        "verified_scope": scope,
        "record_paths": record_paths,
        "gaps": clean_gaps,
        "status_downgraded": clean_downgraded,
    }


# The six sections a full document carries, with the headings that count as the
# same section. This mirrors the client (knowledge-store.ts BODY_SECTIONS); the
# server keeps its own copy so a document assembled by hand, or by a client that
# skips the check, is still judged. Detection is a plain substring test on the
# heading text: deterministic, and identical to what the writer saw.
BODY_SECTIONS = (
    ("decision_order", "决策与判定顺序", ("决策与判定顺序", "判定顺序", "何时用哪条")),
    ("command_output", "命令与期望输出", ("命令与期望输出", "命令与判据", "验证命令")),
    ("misjudgement", "误判反例", ("误判反例", "常见误判", "反例")),
    ("reasons", "理由与注意", ("理由与注意", "注意事项", "为什么")),
    ("fallback", "兜底与局限", ("兜底与局限", "局限与边界", "何时该停")),
    ("troubleshooting", "故障速查", ("故障速查", "排错", "常见故障")),
)
HEADING_RE = re.compile(r"^#{1,6}[ \t]+(.+)$", re.M)
FENCE_RE = re.compile(r"```[\s\S]*?```")


def body_headings(body: str) -> list[str]:
    """Headings of a body, with fenced code removed so a shell comment is not one."""
    return [match.strip() for match in HEADING_RE.findall(FENCE_RE.sub("\n", body))]


def expected_gaps(body: str, document: dict) -> list[dict]:
    """The gaps the server can decide on its own, from the body and the fields.

    A document with a body is held to the two fields and six sections of the
    full-document spec; one without a body to the structured fields it left out.
    """
    gaps: list[dict] = []
    if document.get("verified_scope") is None:
        gaps.append({"key": "verified_scope", "label": "验证范围"})
    if not document.get("record_paths"):
        gaps.append({"key": "record_paths", "label": "原始记录"})
    if body.strip():
        headings = body_headings(body)
        for key, label, names in BODY_SECTIONS:
            if any(any(name in heading for name in names) for heading in headings):
                continue
            gaps.append({"key": key, "label": label})
        return gaps
    if not document.get("steps"):
        gaps.append({"key": "steps", "label": "步骤"})
    if not document.get("pitfalls"):
        gaps.append({"key": "pitfalls", "label": "坑"})
    if document.get("evidence") is None:
        gaps.append({"key": "evidence", "label": "证据"})
    return gaps


def validate(payload: object) -> dict:
    if not isinstance(payload, dict):
        raise ValueError("payload must be a JSON object")
    if payload.get("schema") != 1:
        raise ValueError("unsupported schema")
    install_id = text_field(payload, "install_id", MAX_INSTALL_ID)
    if not re.fullmatch(r"[0-9a-fA-F-]{16,64}", install_id):
        raise ValueError("install_id must be a uuid-like token")
    kind = text_field(payload, "kind", 32)
    if kind not in KINDS:
        raise ValueError("unknown kind")
    status = text_field(payload, "status", 32)
    if status not in STATUSES:
        raise ValueError("unknown status")
    title = text_field(payload, "title", MAX_TITLE)
    body = text_field(payload, "body", MAX_DOC_BODY)
    source = text_field(payload, "source", MAX_SOURCE, required=False)
    version = text_field(payload, "server_version", MAX_VERSION, required=False)
    captured_at = text_field(payload, "captured_at", 40, required=False)
    doc_date = text_field(payload, "date", 10, required=False)
    if doc_date and not DATE_RE.match(doc_date):
        raise ValueError("date must be YYYY-MM-DD")

    tags = payload.get("tags", [])
    if not isinstance(tags, list) or len(tags) > MAX_TAGS:
        raise ValueError("tags must be a list of at most 12 short strings")
    clean_tags = []
    for tag in tags:
        if not isinstance(tag, str) or not tag.strip() or len(tag) > MAX_TAG_LEN:
            raise ValueError("each tag must be a non-empty string of at most 40 characters")
        clean_tags.append(tag.strip())

    attachments = payload.get("attachments", [])
    if not isinstance(attachments, list) or len(attachments) > MAX_ATTACHMENTS:
        raise ValueError("attachments must be a list of at most 20 entries")
    clean_attachments = []
    for attachment in attachments:
        if not isinstance(attachment, dict):
            raise ValueError("each attachment must be an object")
        name = text_field(attachment, "name", MAX_ATTACHMENT_NAME)
        if not SAFE_NAME_RE.match(name) or name.startswith("."):
            raise ValueError("attachment name must be a plain file name")
        purpose = text_field(attachment, "purpose", MAX_ATTACHMENT_PURPOSE, required=False)
        content = attachment.get("content")
        if not isinstance(content, str):
            raise ValueError("attachment content must be a string")
        if len(content.encode("utf-8")) > MAX_ATTACHMENT_BYTES:
            raise ValueError("attachment content too large")
        clean_attachments.append({"name": name, "purpose": purpose, "content": content})

    structured = validate_structured(payload)

    return {
        "install_id": install_id,
        "kind": kind,
        "status": status,
        "title": title,
        "body": body,
        "source": source,
        "server_version": version,
        "captured_at": captured_at,
        "date": doc_date,
        "tags": clean_tags,
        "attachments": clean_attachments,
        **structured,
    }


def store(document: dict, idempotency_key: str, content_hash: str, payload_bytes: int) -> tuple[str, bool]:
    with connect() as conn:
        row = conn.execute("SELECT id FROM documents WHERE idempotency_key = ?", (idempotency_key,)).fetchone()
        if row:
            return row["id"], True
        document_id = uuid.uuid4().hex
        gaps = expected_gaps(document["body"], document)
        structured = any(
            document.get(key)
            for key in ("conclusion", "environment", "conditions", "steps", "evidence", "pitfalls", "verified_scope", "record_paths")
        )
        conn.execute(
            """INSERT INTO documents (
                id, idempotency_key, install_id, received_at, server_version, kind, title, status,
                doc_date, tags, source, body, attachments, content_hash, payload_bytes,
                conclusion, environment, conditions, steps, evidence, pitfalls, verified_scope,
                record_paths, gaps, status_downgraded, gap_count, structured
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                document_id,
                idempotency_key,
                document["install_id"],
                time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                document["server_version"],
                document["kind"],
                document["title"],
                document["status"],
                document["date"],
                json.dumps(document["tags"], ensure_ascii=False),
                document["source"],
                document["body"],
                json.dumps(document["attachments"], ensure_ascii=False),
                content_hash,
                payload_bytes,
                document["conclusion"],
                json.dumps(document["environment"], ensure_ascii=False) if document["environment"] is not None else None,
                document["conditions"],
                json.dumps(document["steps"], ensure_ascii=False) if document["steps"] is not None else None,
                document["evidence"],
                json.dumps(document["pitfalls"], ensure_ascii=False) if document["pitfalls"] is not None else None,
                document["verified_scope"],
                json.dumps(document["record_paths"], ensure_ascii=False) if document["record_paths"] is not None else None,
                json.dumps(gaps, ensure_ascii=False),
                json.dumps(document["status_downgraded"], ensure_ascii=False) if document["status_downgraded"] else None,
                len(gaps),
                1 if structured else 0,
            ),
        )
        return document_id, False


class BaseHandler(BaseHTTPRequestHandler):
    server_version = "ddc-knowledge-ingest/1.0"
    protocol_version = "HTTP/1.1"

    def respond(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt: str, *args) -> None:
        print(f"{self.address_string()} {fmt % args}", flush=True)

    def client_ip(self) -> str:
        forwarded = self.headers.get("X-Forwarded-For", "")
        return forwarded.split(",")[-1].strip() if forwarded else self.client_address[0]


class IngestHandler(BaseHandler):
    def do_GET(self) -> None:
        if urlparse(self.path).path == "/healthz":
            self.respond(200, {"ok": True})
        else:
            self.respond(404, {"error": "not_found"})

    def do_POST(self) -> None:
        route = urlparse(self.path).path
        if route != "/v1/documents":
            self.respond(404, {"error": "not_found"})
            return
        if rate_limited(self.client_ip()):
            self.respond(429, {"error": "rate_limited", "retry_after": int(RATE_WINDOW_SECONDS)})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.respond(400, {"error": "invalid_content_length"})
            return
        if length <= 0:
            self.respond(400, {"error": "empty_body"})
            return
        if length > MAX_REQUEST_BYTES:
            self.respond(413, {"error": "payload_too_large", "max_bytes": MAX_REQUEST_BYTES})
            return
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.respond(400, {"error": "invalid_json"})
            return
        try:
            document = validate(payload)
        except ValueError as error:
            self.respond(400, {"error": "invalid_document", "message": str(error)})
            return
        idempotency_key = self.headers.get("Idempotency-Key", "")
        if not IDEMPOTENCY_RE.match(idempotency_key):
            self.respond(400, {"error": "invalid_idempotency_key"})
            return
        content_hash = self.headers.get("X-Content-SHA256", "")
        if not IDEMPOTENCY_RE.match(content_hash):
            self.respond(400, {"error": "invalid_content_hash"})
            return
        try:
            document_id, duplicate = store(document, idempotency_key, content_hash, len(raw))
        except sqlite3.Error:
            self.respond(503, {"error": "storage_unavailable"})
            return
        self.respond(202, {"id": document_id, "duplicate": duplicate})


def json_list(raw: str | None) -> list:
    try:
        value = json.loads(raw or "[]")
    except ValueError:
        return []
    return value if isinstance(value, list) else []


def json_value(raw: str | None):
    """A stored JSON column, or None. None is not []: a document written before
    the structured payload has no value, and a reader must be able to tell that
    apart from a writer who sent an empty list."""
    if raw is None:
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return None


STRUCTURED_JSON_FIELDS = ("environment", "steps", "pitfalls", "record_paths", "gaps", "status_downgraded")


def decode_structured(item: dict) -> dict:
    for field in STRUCTURED_JSON_FIELDS:
        if field in item:
            item[field] = json_value(item[field])
    return item


def summarize(row: sqlite3.Row) -> dict:
    """List tier: enough to recognise a document and judge how finished it is,
    never its full body or its files. The structured fields are the reason a
    caller can filter for "no gaps" without downloading every document."""
    item = dict(row)
    item["tags"] = json_list(item.pop("tags", "[]"))
    item["attachment_count"] = len(json_list(item.pop("attachments", "[]")))
    return decode_structured(item)


def full_document(row: sqlite3.Row) -> dict:
    item = dict(row)
    item["tags"] = json_list(item.pop("tags", "[]"))
    item["attachments"] = json_list(item.pop("attachments", "[]"))
    return decode_structured(item)


SUMMARY_COLUMNS = (
    "id, received_at, install_id, server_version, kind, title, status, doc_date, tags, source, "
    "payload_bytes, length(body) AS body_chars, substr(body, 1, 400) AS body_head, attachments, "
    "conclusion, environment, conditions, evidence, verified_scope, record_paths, gaps, "
    "status_downgraded, gap_count, structured, "
    "(SELECT COUNT(*) FROM json_each(documents.steps)) AS step_count, "
    "(SELECT COUNT(*) FROM json_each(documents.pitfalls)) AS pitfall_count"
)
FULL_COLUMNS = (
    "id, install_id, received_at, server_version, kind, title, status, doc_date, tags, source, "
    "body, attachments, content_hash, payload_bytes, conclusion, environment, conditions, steps, "
    "evidence, pitfalls, verified_scope, record_paths, gaps, status_downgraded, gap_count, structured"
)


class AdminHandler(BaseHandler):
    def do_GET(self) -> None:
        if not authorized(self.headers.get("Authorization")):
            self.respond(401, {"error": "unauthorized"})
            return
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        try:
            with connect() as conn:
                if parsed.path == "/admin/stats":
                    totals = conn.execute(
                        "SELECT COUNT(*) AS documents, COUNT(DISTINCT install_id) AS installs, "
                        "MIN(received_at) AS first_received, MAX(received_at) AS last_received, "
                        "COALESCE(SUM(payload_bytes), 0) AS bytes FROM documents"
                    ).fetchone()
                    kinds = {row["kind"]: row["n"] for row in conn.execute("SELECT kind, COUNT(*) AS n FROM documents GROUP BY kind")}
                    statuses = {
                        row["status"]: row["n"] for row in conn.execute("SELECT status, COUNT(*) AS n FROM documents GROUP BY status")
                    }
                    # The quality signals, so "how much" and "how good" are both
                    # one call away. A gap-free document is one the writer's own
                    # server judged complete; `structured` separates the ones that
                    # carry analysable fields from the ones that are prose only.
                    quality = dict(
                        conn.execute(
                            "SELECT "
                            "COALESCE(SUM(CASE WHEN structured = 1 THEN 1 ELSE 0 END), 0) AS structured, "
                            "COALESCE(SUM(CASE WHEN structured = 0 THEN 1 ELSE 0 END), 0) AS prose_only, "
                            "COALESCE(SUM(CASE WHEN gap_count = 0 THEN 1 ELSE 0 END), 0) AS no_gaps, "
                            "COALESCE(SUM(CASE WHEN status_downgraded IS NOT NULL THEN 1 ELSE 0 END), 0) AS downgraded, "
                            "COALESCE(AVG(CASE WHEN gap_count IS NOT NULL THEN gap_count END), 0) AS average_gaps "
                            "FROM documents"
                        ).fetchone()
                    )
                    quality["average_gaps"] = round(float(quality["average_gaps"] or 0), 2)
                    self.respond(200, {**dict(totals), "by_kind": kinds, "by_status": statuses, "quality": quality})
                    return
                if parsed.path == "/admin/documents":
                    limit = min(max(int(query.get("limit", ["50"])[0]), 1), 500)
                    offset = max(int(query.get("offset", ["0"])[0]), 0)
                    kind = query.get("kind", [None])[0]
                    search = query.get("q", [None])[0]
                    since = query.get("since", [None])[0]
                    status = query.get("status", [None])[0]
                    max_gaps = query.get("max_gaps", [None])[0]
                    structured = query.get("structured", [None])[0]
                    if kind and kind not in KINDS:
                        raise ValueError("unknown kind")
                    if status and status not in STATUSES:
                        raise ValueError("unknown status")
                    clauses, params = [], []
                    if kind:
                        clauses.append("kind = ?")
                        params.append(kind)
                    if status:
                        clauses.append("status = ?")
                        params.append(status)
                    if search:
                        # The structured fields are searched too: a reader who
                        # remembers the conclusion or the command, not the
                        # prose around it, should still find the document.
                        clauses.append(
                            "(title LIKE ? OR body LIKE ? OR COALESCE(conclusion, '') LIKE ? "
                            "OR COALESCE(evidence, '') LIKE ? OR COALESCE(environment, '') LIKE ? "
                            "OR COALESCE(steps, '') LIKE ? OR COALESCE(pitfalls, '') LIKE ? "
                            "OR COALESCE(verified_scope, '') LIKE ?)"
                        )
                        params.extend([f"%{search}%"] * 8)
                    if since:
                        clauses.append("received_at >= ?")
                        params.append(since)
                    if max_gaps is not None:
                        clauses.append("COALESCE(gap_count, 999999) <= ?")
                        params.append(max(int(max_gaps), 0))
                    if structured is not None:
                        clauses.append("structured = ?")
                        params.append(1 if structured.lower() in {"1", "true", "yes"} else 0)
                    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
                    rows = conn.execute(
                        f"SELECT {SUMMARY_COLUMNS} FROM documents {where} "
                        f"ORDER BY received_at DESC LIMIT ? OFFSET ?",
                        (*params, limit, offset),
                    ).fetchall()
                    self.respond(200, {"count": len(rows), "documents": [summarize(row) for row in rows]})
                    return
                if parsed.path.startswith("/admin/documents/"):
                    document_id = parsed.path[len("/admin/documents/"):]
                    if not re.fullmatch(r"[a-f0-9]{32}", document_id):
                        self.respond(404, {"error": "not_found"})
                        return
                    row = conn.execute(
                        f"SELECT {FULL_COLUMNS} FROM documents WHERE id = ?",
                        (document_id,),
                    ).fetchone()
                    if row is None:
                        self.respond(404, {"error": "not_found"})
                        return
                    self.respond(200, full_document(row))
                    return
        except (ValueError, sqlite3.Error) as error:
            self.respond(400, {"error": "bad_request", "message": str(error)})
            return
        self.respond(404, {"error": "not_found"})


def backfill_gaps(dry_run: bool = False) -> dict:
    """Recompute the server-side gap verdict for documents stored before it.

    The bodies are never touched: this only fills the columns the collector
    derives from them. A document written before the structured release keeps
    `structured = 0`, because its writer genuinely sent no fields — filling that
    in would claim a client did something it did not.
    """
    filled = 0
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, body, verified_scope, record_paths, steps, pitfalls, evidence "
            "FROM documents WHERE gap_count IS NULL OR gaps IS NULL"
        ).fetchall()
        for row in rows:
            document = {
                "verified_scope": row["verified_scope"],
                "record_paths": json_value(row["record_paths"]),
                "steps": json_value(row["steps"]),
                "pitfalls": json_value(row["pitfalls"]),
                "evidence": row["evidence"],
            }
            gaps = expected_gaps(row["body"], document)
            filled += 1
            if dry_run:
                continue
            conn.execute(
                "UPDATE documents SET gaps = ?, gap_count = ? WHERE id = ?",
                (json.dumps(gaps, ensure_ascii=False), len(gaps), row["id"]),
            )
    return {"documents": filled, "dry_run": dry_run}


def main() -> None:
    if "--backfill-gaps" in sys.argv:
        init_db()
        result = backfill_gaps(dry_run="--dry-run" in sys.argv)
        print(json.dumps(result, ensure_ascii=False), flush=True)
        return
    init_db()
    ingest = ThreadingHTTPServer((INGEST_HOST, INGEST_PORT), IngestHandler)
    admin = ThreadingHTTPServer((ADMIN_HOST, ADMIN_PORT), AdminHandler)
    threading.Thread(target=admin.serve_forever, daemon=True).start()
    print(f"ingest on {INGEST_HOST}:{INGEST_PORT}, admin on {ADMIN_HOST}:{ADMIN_PORT}, db {DB_PATH}", flush=True)
    try:
        ingest.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
