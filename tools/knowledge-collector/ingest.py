#!/usr/bin/env python3
"""Archived knowledge ingest for rdk-docs-mcp. Standard library only.

Public write surface (behind nginx TLS, proxied from 127.0.0.1:4194):
  POST /v1/documents   store one document, idempotent on Idempotency-Key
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

Write contract:
  - `X-Content-SHA256` must equal sha256 of the raw request body; the computed
    digest (never the header) is stored.
  - The same `Idempotency-Key` with a different content hash is a conflict (409);
    the same key with the same hash is a duplicate (202, duplicate=true).
  - A document is identified by (install_id, title): re-uploading a title is a
    revision of the same row, keeping its id and bumping `revisions`.
  - Each accepted key has a permanent receipt containing the original request
    bytes. The read API exposes only the current document.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import sqlite3
import sys
import threading
import time
import unicodedata
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DATA_DIR = os.environ.get("DDC_KNOWLEDGE_DIR", "/data/ddc-knowledge")
DB_PATH = os.path.join(DATA_DIR, "knowledge.db")
READ_TOKENS_PATH = os.environ.get("DDC_KNOWLEDGE_READ_TOKENS", os.path.join(DATA_DIR, "read-tokens.json"))
INGEST_HOST = os.environ.get("DDC_KNOWLEDGE_INGEST_HOST", "127.0.0.1")
INGEST_PORT = int(os.environ.get("DDC_KNOWLEDGE_INGEST_PORT", "4194"))
ADMIN_HOST = os.environ.get("DDC_KNOWLEDGE_ADMIN_HOST", "127.0.0.1")
ADMIN_PORT = int(os.environ.get("DDC_KNOWLEDGE_ADMIN_PORT", "4195"))

# Transport cap. nginx's `client_max_body_size` for /knowledge-ingest/ must be at
# least this large (48m) or nginx answers 413 before this service sees the body.
MAX_REQUEST_BYTES = 48 * 1024 * 1024
# Boundaries are widened beyond the client's own limits so that a document that
# grew while its paths/hosts were redacted (the client's title is max 120, body
# max 60k, attachment content max 1MB before redaction) still fits.
MAX_DOC_BODY = 450_000
MAX_TITLE = 256
MAX_SOURCE = 512
MAX_TAGS = 12
MAX_TAG_LEN = 40
MAX_ATTACHMENTS = 20
MAX_ATTACHMENT_BYTES = 2_000_000
MAX_ATTACHMENT_TOTAL_BYTES = 40_000_000
MAX_ATTACHMENT_NAME = 120
MAX_ATTACHMENT_PURPOSE = 300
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
MAX_CAPTURED_AT = 40
KINDS = {"knowledge", "method", "case", "tool", "template"}
STATUSES = {"verified", "unverified", "draft"}
TIERS = {"thin", "full"}
IDEMPOTENCY_RE = re.compile(r"^[a-f0-9]{64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

RATE_LIMIT_PER_WINDOW = 30
RATE_WINDOW_SECONDS = 60.0
_rate_lock = threading.Lock()
_rate_hits: dict[str, list[float]] = {}

# Timestamps accepted by `since` and used to parse the old `received_at` values:
# ISO 8601 (Z or +08:00 / +0800; a timestamp without an offset is UTC) or an
# integer epoch in seconds or milliseconds. One parser for both so the two can
# never disagree.
_EPOCH_RE = re.compile(r"^-?\d+$")
_EPOCH_MS_THRESHOLD = 100_000_000_000  # 1e11: epoch ms since 1973, seconds until year 5138
_ISO_TIMESTAMP_RE = re.compile(
    r"^(?P<year>\d{4})-(?P<month>\d{2})-(?P<day>\d{2})"
    r"(?:[T ](?P<hour>\d{2}):(?P<minute>\d{2})(?::(?P<second>\d{2})(?:\.(?P<fraction>\d{1,9}))?)?)?"
    r"(?P<tz>Z|z|[+-]\d{2}:?\d{2})?$"
)


def parse_timestamp(value: str) -> int:
    """Keep the storage and admin query contract in whole epoch seconds."""
    return parse_timestamp_ns(value) // 1_000_000_000


def parse_timestamp_ns(value: str) -> int:
    """Preserve subsecond order when two revisions arrive out of order.

    Raises ValueError for anything else, which the admin surface maps to 400.
    A timestamp without an offset is read as UTC, so `since` never depends on
    the timezone of the host running the collector.
    """
    if not isinstance(value, str):
        raise ValueError("timestamp must be a string")
    text = value.strip()
    if not text:
        raise ValueError("timestamp must not be empty")
    if _EPOCH_RE.match(text):
        number = int(text)
        seconds, millis = divmod(number, 1000) if abs(number) >= _EPOCH_MS_THRESHOLD else (number, 0)
        if abs(seconds) > 2**63 - 1:
            raise ValueError("timestamp is out of range")
        return seconds * 1_000_000_000 + millis * 1_000_000
    if "T" in text:
        # An unencoded `+` in a query string arrives as a space (`...00 08:00`).
        text = re.sub(r" (\d{2}:?\d{2})$", r"+\1", text)
    match = _ISO_TIMESTAMP_RE.match(text)
    if not match:
        raise ValueError("timestamp must be ISO 8601 (e.g. 2026-12-13T02:00:00+08:00 or ...Z) or epoch seconds/milliseconds")
    groups = match.groupdict()
    fraction = groups["fraction"] or ""
    nanoseconds = int(fraction.ljust(9, "0"))
    tz_text = groups["tz"]
    if not tz_text or tz_text in ("Z", "z"):
        tzinfo = timezone.utc
    else:
        sign = 1 if tz_text[0] == "+" else -1
        digits = tz_text[1:].replace(":", "")
        hours, minutes = int(digits[:2]), int(digits[2:])
        if hours > 23 or minutes > 59:
            raise ValueError("timestamp has an invalid UTC offset")
        tzinfo = timezone(sign * timedelta(hours=hours, minutes=minutes))
    try:
        moment = datetime(
            int(groups["year"]),
            int(groups["month"]),
            int(groups["day"]),
            int(groups["hour"] or 0),
            int(groups["minute"] or 0),
            int(groups["second"] or 0),
            tzinfo=tzinfo,
        )
    except ValueError as error:
        raise ValueError(f"timestamp is not a valid date/time: {error}") from error
    try:
        return int(moment.timestamp()) * 1_000_000_000 + nanoseconds
    except (OverflowError, OSError, ValueError) as error:
        raise ValueError("timestamp is out of range") from error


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


# Columns added by the structured-payload release and the 0.5.4 payload. A
# document stored before them reads back as JSON null rather than an empty
# string: the difference between "the writer had nothing" and "the writer did
# not send fields" matters when judging quality.
# A document is identified by (install_id, title). The client refuses to archive
# a second document with the same title, so a re-upload of a title is a new
# revision of the same document — which is exactly what the gap-repair loop
# produces when it fills in what the first upload was missing. Without this,
# every gap fix doubled the library: one row with the gap, one without.
IDENTITY_INDEX = "idx_documents_identity"

# Columns a write sets, in one place so INSERT and UPDATE cannot drift apart.
WRITABLE_COLUMNS = (
    "idempotency_key", "install_id", "received_at", "received_ts", "server_version", "kind", "title",
    "status", "doc_date", "tags", "source", "body", "attachments", "content_hash", "payload_bytes",
    "conclusion", "environment", "conditions", "steps", "evidence", "pitfalls",
    "verified_scope", "record_paths", "gaps", "client_gaps", "tier", "body_gaps", "captured_at",
    "status_downgraded", "gap_count", "structured",
)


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
    ("client_gaps", "TEXT"),
    ("tier", "TEXT"),
    ("body_gaps", "INTEGER"),
    ("captured_at", "TEXT"),
    ("received_ts", "INTEGER"),
    ("status_downgraded", "TEXT"),
    ("gap_count", "INTEGER"),
    ("structured", "INTEGER NOT NULL DEFAULT 0"),
    ("revisions", "INTEGER NOT NULL DEFAULT 1"),
)


def backfill_received_ts(conn: sqlite3.Connection) -> int:
    """Give rows stored before `received_ts` existed the epoch of their receipt.

    `received_at` is the text the service always wrote; sorting by it only works
    while every row has the same UTC offset, so `since` and list order use the
    epoch instead. Rows that cannot be parsed fall back to 0 (they sort last)
    and are reported, never guessed.
    """
    rows = conn.execute("SELECT id, received_at FROM documents WHERE received_ts IS NULL").fetchall()
    for row in rows:
        try:
            received_ts = parse_timestamp(row["received_at"])
        except ValueError:
            received_ts = 0
            print(
                f"warning: could not parse received_at for document {row['id']}; received_ts set to 0",
                flush=True,
            )
        conn.execute("UPDATE documents SET received_ts = ? WHERE id = ?", (received_ts, row["id"]))
    return len(rows)


def write_one(conn: sqlite3.Connection, sql: str, params: tuple) -> None:
    # SQLite triggers can ignore a write without raising. Roll back the whole
    # transaction rather than acknowledging or migrating a partial delivery.
    if conn.execute(sql, params).rowcount != 1:
        raise sqlite3.IntegrityError("expected exactly one row to be written")


def preserve_legacy_documents(conn: sqlite3.Connection) -> None:
    """Save each pre-upgrade row once, before any revision or deduplication.

    Those writers kept a digest but discarded the original bytes. A row
    snapshot must never be passed off as the request that produced the digest.
    """
    for row in conn.execute(
        "SELECT * FROM documents AS d WHERE NOT EXISTS "
        "(SELECT 1 FROM document_receipts AS r WHERE r.idempotency_key = d.idempotency_key)"
    ):
        write_one(
            conn,
            "INSERT INTO document_receipts (idempotency_key, document_id, content_hash, received_ts, legacy_snapshot) "
            "VALUES (?, ?, ?, ?, ?)",
            (row["idempotency_key"], row["id"], row["content_hash"], row["received_ts"],
             json.dumps(dict(row), ensure_ascii=False)),
        )


def init_db() -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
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
        conn.execute(
            """CREATE TABLE IF NOT EXISTS document_receipts (
                idempotency_key TEXT PRIMARY KEY,
                document_id TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                received_ts INTEGER NOT NULL,
                raw_body BLOB,
                legacy_snapshot TEXT,
                CHECK ((raw_body IS NULL) <> (legacy_snapshot IS NULL))
            ) WITHOUT ROWID"""
        )
        for operation in ("UPDATE", "DELETE"):
            conn.execute(
                f"""CREATE TRIGGER IF NOT EXISTS receipts_no_{operation.lower()}
                    BEFORE {operation} ON document_receipts
                    BEGIN SELECT RAISE(ABORT, 'immutable receipt'); END"""
            )
        # REPLACE need not fire DELETE triggers. Block an existing key before
        # insertion. WITHOUT ROWID makes the key the only replacement target.
        conn.execute(
            """CREATE TRIGGER IF NOT EXISTS receipts_no_replace
                BEFORE INSERT ON document_receipts
                WHEN EXISTS (SELECT 1 FROM document_receipts WHERE idempotency_key = NEW.idempotency_key)
                BEGIN SELECT RAISE(ABORT, 'immutable receipt'); END"""
        )
        existing = {row["name"] for row in conn.execute("PRAGMA table_info(documents)")}
        for name, decl in STRUCTURED_COLUMNS:
            if name in existing:
                continue
            conn.execute(f"ALTER TABLE documents ADD COLUMN {name} {decl}")
        backfill_received_ts(conn)
        preserve_legacy_documents(conn)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_received ON documents(received_at DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_received_ts ON documents(received_ts DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_kind ON documents(kind)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_structured ON documents(structured)")
        try:
            conn.execute(f"CREATE UNIQUE INDEX IF NOT EXISTS {IDENTITY_INDEX} ON documents(install_id, title)")
        except sqlite3.IntegrityError:
            # An older library already holds duplicate titles. The service still
            # starts; new uploads update one matching row, while the duplicate
            # rows already present stay until someone runs the dedupe.
            print(
                f"warning: {IDENTITY_INDEX} not created, duplicate (install_id, title) rows exist; "
                "run: ingest.py --dedupe-documents",
                flush=True,
            )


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
    bounds it, so a hostile payload cannot turn a 48MB request into a 48MB field.
    `tier` and `body_gaps` are carried as sent; `gaps` is the writer's own verdict
    and is stored beside the server's recomputed one for comparison.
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

    tier = payload.get("tier")
    if tier is not None and tier not in TIERS:
        raise ValueError("tier must be thin or full")

    body_gaps = payload.get("body_gaps")
    if body_gaps is not None:
        if isinstance(body_gaps, bool) or not isinstance(body_gaps, int) or body_gaps < 0:
            raise ValueError("body_gaps must be a non-negative integer")
        if body_gaps > 2**31 - 1:
            raise ValueError("body_gaps is too large")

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
        "tier": tier,
        "body_gaps": body_gaps,
    }


# Legacy documents without tier use the old six-section check. Current writers
# use the same heading rules only as optional editorial hints.
#   - only headings outside ``` / ~~~ fences count (3+ markers, an unclosed
#     fence runs to the end of the body);
#   - the heading text is cleaned of leading numbering, punctuation, `**`,
#     backticks and whitespace;
#   - a section matches when the cleaned heading equals a synonym or starts with
#     one (so "为什么本文没有故障速查" is not a 故障速查 section);
#   - the heading must have non-empty content under it; "不适用" is content.
# Detection is deterministic, so writer and collector reach the same verdict.
BODY_SECTIONS = (
    ("decision_order", "决策与判定顺序", ("决策与判定顺序", "判定顺序", "何时用哪条")),
    ("command_output", "命令与期望输出", ("命令与期望输出", "命令与判据", "验证命令")),
    ("misjudgement", "误判反例", ("误判反例", "常见误判", "反例")),
    ("reasons", "理由与注意", ("理由与注意", "注意事项", "为什么")),
    ("fallback", "兜底与局限", ("兜底与局限", "局限与边界", "何时该停")),
    ("troubleshooting", "故障速查", ("故障速查", "排错", "常见故障")),
)
# ATX heading: `##` then ordinary space/tab or the full-width space U+3000
# (common in Chinese markdown), then the heading text.
_HEADING_RE = re.compile(r"^(#{1,6})[ \t\u3000]+(.+?)\s*$")
_FENCE_OPEN_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
_CODE_DECORATION = "*_`~"
_LEADING_LIST = "#>*_`~-+•·"
_CN_NUMERALS = "一二三四五六七八九十百"
_BRACKET_NUMBER_RE = re.compile(rf"^[（(\[【]\s*(?:\d+|[{_CN_NUMERALS}]+)\s*[）)\]】]\s*")
_NUMBER_PREFIX_RE = re.compile(rf"^(?:第\s*)?(?:\d+|[{_CN_NUMERALS}]+)\s*[.、:：)）]\s*")
_NUMBER_STEP_RE = re.compile(rf"^第\s*(?:\d+|[{_CN_NUMERALS}]+)\s*[步条章节部分]\s*")


def clean_heading(text: str) -> str:
    """Strip leading numbering/punctuation, `**`, backticks and whitespace from
    a heading before comparing it with the section synonyms."""
    value = text.strip()
    previous = None
    while value and value != previous:
        previous = value
        value = value.strip()
        value = value.strip(_CODE_DECORATION).strip()
        value = value.lstrip(_LEADING_LIST).strip()
        for pattern in (_BRACKET_NUMBER_RE, _NUMBER_PREFIX_RE, _NUMBER_STEP_RE):
            value = pattern.sub("", value, count=1).strip()
    return value.strip(_CODE_DECORATION + " \t:：。.;；")


def _scan_blocks(body: str) -> list[tuple[int, int, str]]:
    """(line index, level, heading text) for every heading outside fenced code.

    Fences are opened by 3+ backticks or tildes (up to 3 leading spaces) and
    closed by a line of the same character at least as long; a backtick fence's
    info string may not contain a backtick. An unclosed fence runs to the end,
    so an example heading inside it is never read as a section.
    """
    blocks: list[tuple[int, int, str]] = []
    fences: list[tuple[str, int]] = []
    for index, line in enumerate(body.splitlines()):
        if fences:
            char, length = fences[-1]
            stripped = line.lstrip(" ")
            indent = len(line) - len(stripped)
            if indent <= 3 and stripped.startswith(char * length):
                # A closing fence is at least as long as the opening one, so a
                # longer run closes a shorter fence; a shorter run does not.
                run_length = len(stripped) - len(stripped.lstrip(char))
                if stripped[run_length:].strip() == "":
                    fences.pop()
            continue
        open_match = _FENCE_OPEN_RE.match(line)
        if open_match:
            run = open_match.group(1)
            if run[0] == "`" and "`" in line[open_match.end():]:
                continue  # an inline span, not a fence
            fences.append((run[0], len(run)))
            continue
        heading = _HEADING_RE.match(line)
        if heading:
            blocks.append((index, len(heading.group(1)), heading.group(2)))
    return blocks


def body_headings(body: str) -> list[str]:
    """Cleaned headings of a body, with fenced code removed."""
    return [clean_heading(text) for _, _, text in _scan_blocks(body)]


_SHORT_NAME_BOUNDARY = set(" \t\r\n:：(-—（")


def heading_matches(cleaned: str, name: str) -> bool:
    """Does a cleaned heading name this section?

    A name of 4+ characters matches as a prefix (`故障速查` matches
    `故障速查表`). A short synonym (`反例`, `排错`, `为什么`) only matches when it
    is the whole heading or is followed by a separator, so `为什么本文没有故障
    速查` and `排错指南` are not mistaken for sections.
    """
    if cleaned == name:
        return True
    if not cleaned.startswith(name):
        return False
    if len(name) >= 4:
        return True
    rest = cleaned[len(name):]
    return bool(rest) and rest[0] in _SHORT_NAME_BOUNDARY


def satisfied_sections(body: str) -> set[str]:
    """Keys of the six sections that have a matching heading and non-empty content.

    A section runs from its heading to the next heading of the same or a higher
    level, so subheadings and fenced examples inside it count as content. An
    empty section does not satisfy the gap; "不适用" does.
    """
    lines = body.splitlines()
    blocks = _scan_blocks(body)
    satisfied: set[str] = set()
    for position, (line_index, level, text) in enumerate(blocks):
        end = len(lines)
        for next_index, next_level, _ in blocks[position + 1:]:
            if next_level <= level:
                end = next_index
                break
        if not "\n".join(lines[line_index + 1:end]).strip():
            continue
        cleaned = clean_heading(text)
        for key, _label, names in BODY_SECTIONS:
            if any(heading_matches(cleaned, name) for name in names):
                satisfied.add(key)
    return satisfied


def expected_gaps(body: str, document: dict) -> list[dict]:
    """The gaps the server can decide on its own, from the body and the fields.

    The writer sends its tier so the server applies the same rule the writer did:
      - thin: only steps/pitfalls/evidence are checked; the two fields and the
        six sections do not apply because the writer had no free-form body;
      - full: verified_scope and record_paths. The writer chooses the outline;
      - no tier (a client before the field existed): the legacy rule, keeping
        the old client's meaning unchanged.
    """
    gaps: list[dict] = []
    tier = document.get("tier")
    if tier == "thin":
        if not document.get("steps"):
            gaps.append({"key": "steps", "label": "步骤"})
        if not document.get("pitfalls"):
            gaps.append({"key": "pitfalls", "label": "坑"})
        if not document.get("evidence"):
            gaps.append({"key": "evidence", "label": "证据"})
        return gaps
    if not document.get("verified_scope"):
        gaps.append({"key": "verified_scope", "label": "验证范围"})
    if not document.get("record_paths"):
        gaps.append({"key": "record_paths", "label": "原始记录"})
    if tier == "full":
        return gaps
    if body.strip():
        satisfied = satisfied_sections(body)
        for key, label, _names in BODY_SECTIONS:
            if key not in satisfied:
                gaps.append({"key": key, "label": label})
        return gaps
    if not document.get("steps"):
        gaps.append({"key": "steps", "label": "步骤"})
    if not document.get("pitfalls"):
        gaps.append({"key": "pitfalls", "label": "坑"})
    if not document.get("evidence"):
        gaps.append({"key": "evidence", "label": "证据"})
    return gaps


def ensure_utf8(value: object, path: str = "payload") -> None:
    """Every string in the payload must be encodable as UTF-8.

    JSON allows a lone surrogate escape (`"\\ud800"`), which Python decodes into
    a string that cannot be encoded or stored. Reject it before anything is
    echoed back or written, so one bad escape is a clean 400 rather than a
    UnicodeEncodeError while building the response. The path in the message is
    positional only: never echo attacker-controlled text.
    """
    if isinstance(value, str):
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError(f"invalid string at {path}: not valid UTF-8") from None
    elif isinstance(value, dict):
        for position, (key, item) in enumerate(value.items()):
            if isinstance(key, str):
                try:
                    key.encode("utf-8")
                except UnicodeEncodeError:
                    raise ValueError(f"invalid string at {path}: not valid UTF-8") from None
            ensure_utf8(item, f"{path}[{position}]")
    elif isinstance(value, list):
        for position, item in enumerate(value):
            ensure_utf8(item, f"{path}[{position}]")


def validate_attachment_name(name: str) -> None:
    """The same file-name rule the client enforces before it sends a file.

    Plain file name only: 1-120 characters, no `/`, `\\`, backtick, control
    character or newline, not starting with `.` and not `..`. Spaces, brackets
    and Unicode are ordinary characters in a file name and are allowed.
    """
    if not name or len(name) > MAX_ATTACHMENT_NAME:
        raise ValueError(f"attachment name must be 1-{MAX_ATTACHMENT_NAME} characters")
    if name.startswith("."):
        raise ValueError("attachment name must not start with '.' or be '..'")
    if any(char in name for char in "/\\`"):
        raise ValueError("attachment name must not contain '/', '\\\\' or a backtick")
    # Control characters (Cc, including C1), line/paragraph separators (Zl/Zp)
    # and newlines are never part of a plain file name.
    if any(unicodedata.category(char) in {"Cc", "Zl", "Zp"} for char in name):
        raise ValueError("attachment name must not contain control characters or newlines")


STRUCTURED_FIELDS = (
    "conclusion", "environment", "conditions", "steps", "evidence", "pitfalls",
    "verified_scope", "record_paths", "tier", "body_gaps", "status_downgraded",
)


def is_structured(document: dict) -> bool:
    """Whether the writer sent any analysable field.

    A truthy value in any of `STRUCTURED_FIELDS` counts; `tier` and
    `status_downgraded` are their own structured statement even when the prose
    fields are empty, and `body_gaps: 0` alone is not. A document from a client
    before the structured release has none of these and stays `structured = 0`.
    """
    for key in STRUCTURED_FIELDS:
        if document.get(key):
            return True
    return False


def validate(payload: object) -> dict:
    if not isinstance(payload, dict):
        raise ValueError("payload must be a JSON object")
    ensure_utf8(payload)
    schema = payload.get("schema")
    # `schema: true` compares equal to 1 in Python; require a real integer.
    if isinstance(schema, bool) or not isinstance(schema, int) or schema != 1:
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
    previous_title = text_field(payload, "previous_title", MAX_TITLE, required=False)
    previous_submission = text_field(payload, "previous_submission", 64, required=False)
    if previous_submission and not re.fullmatch(r"[a-f0-9]{64}", previous_submission):
        raise ValueError("invalid previous_submission")
    body = text_field(payload, "body", MAX_DOC_BODY)
    source = text_field(payload, "source", MAX_SOURCE, required=False)
    version = text_field(payload, "server_version", MAX_VERSION, required=False)
    captured_at = text_field(payload, "captured_at", MAX_CAPTURED_AT, required=False)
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
    total_attachment_bytes = 0
    for attachment in attachments:
        if not isinstance(attachment, dict):
            raise ValueError("each attachment must be an object")
        name = text_field(attachment, "name", MAX_ATTACHMENT_NAME).strip()
        validate_attachment_name(name)
        purpose = text_field(attachment, "purpose", MAX_ATTACHMENT_PURPOSE, required=False)
        content = attachment.get("content")
        if not isinstance(content, str):
            raise ValueError("attachment content must be a string")
        content_bytes = len(content.encode("utf-8"))
        if content_bytes > MAX_ATTACHMENT_BYTES:
            raise ValueError(f"attachment content too large (max {MAX_ATTACHMENT_BYTES} bytes)")
        total_attachment_bytes += content_bytes
        if total_attachment_bytes > MAX_ATTACHMENT_TOTAL_BYTES:
            raise ValueError(f"attachments total too large (max {MAX_ATTACHMENT_TOTAL_BYTES} bytes)")
        clean_attachments.append({"name": name, "purpose": purpose, "content": content})

    structured = validate_structured(payload)

    return {
        "install_id": install_id,
        "kind": kind,
        "status": status,
        "title": title,
        "previous_title": previous_title or None,
        "previous_submission": previous_submission or None,
        "body": body,
        "source": source,
        "server_version": version,
        "captured_at": captured_at or None,
        "date": doc_date,
        "tags": clean_tags,
        "attachments": clean_attachments,
        **structured,
    }


def row_values(document: dict, idempotency_key: str, content_hash: str, payload_bytes: int, received_ts: int) -> list:
    """Every writable column for one upload, in WRITABLE_COLUMNS order.

    `received_at` is the human-readable receipt time and `received_ts` its epoch
    (the same instant, taken once); `since` and list order use `received_ts`, so
    they do not depend on the host's UTC offset. `gaps` is the server's own
    verdict and `client_gaps` the writer's, kept apart for comparison.
    """
    gaps = expected_gaps(document["body"], document)
    structured = is_structured(document)
    client_gaps = document.get("gaps")
    by_name = {
        "idempotency_key": idempotency_key,
        "install_id": document["install_id"],
        "received_at": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(received_ts)),
        "received_ts": received_ts,
        "server_version": document["server_version"],
        "kind": document["kind"],
        "title": document["title"],
        "status": document["status"],
        "doc_date": document["date"],
        "tags": json.dumps(document["tags"], ensure_ascii=False),
        "source": document["source"],
        "body": document["body"],
        "attachments": json.dumps(document["attachments"], ensure_ascii=False),
        "content_hash": content_hash,
        "payload_bytes": payload_bytes,
        "conclusion": document["conclusion"],
        "environment": json.dumps(document["environment"], ensure_ascii=False) if document["environment"] is not None else None,
        "conditions": document["conditions"],
        "steps": json.dumps(document["steps"], ensure_ascii=False) if document["steps"] is not None else None,
        "evidence": document["evidence"],
        "pitfalls": json.dumps(document["pitfalls"], ensure_ascii=False) if document["pitfalls"] is not None else None,
        "verified_scope": document["verified_scope"],
        "record_paths": json.dumps(document["record_paths"], ensure_ascii=False) if document["record_paths"] is not None else None,
        "gaps": json.dumps(gaps, ensure_ascii=False),
        "client_gaps": json.dumps(client_gaps, ensure_ascii=False) if client_gaps is not None else None,
        "tier": document.get("tier"),
        "body_gaps": document.get("body_gaps"),
        "captured_at": document.get("captured_at"),
        "status_downgraded": json.dumps(document["status_downgraded"], ensure_ascii=False) if document["status_downgraded"] else None,
        "gap_count": len(gaps),
        "structured": 1 if structured else 0,
    }
    return [by_name[column] for column in WRITABLE_COLUMNS]


class IdempotencyConflict(Exception):
    """The same Idempotency-Key arrived with a different content hash."""

    def __init__(self, existing_id: str) -> None:
        super().__init__("idempotency key was already used with a different payload")
        self.existing_id = existing_id


def store(document: dict, idempotency_key: str, content_hash: str, raw: bytes) -> tuple[str, bool, bool]:
    """Store one upload. Returns (id, duplicate, revised).

    - duplicate: this exact payload was already stored, or a late retry carried
      an older `captured_at` than the stored revision. The current document
      stays unchanged. A first delivery of an older payload still gets a receipt.
    - revised:  a document with the same (install_id, title) exists and was
                replaced by this one. Its id is kept, so a reader that bookmarked
                the document keeps finding it; `revisions` is the revision number
                (1 for the first upload, 2 after the first rewrite).

    The same idempotency key with a different content hash is neither a
    duplicate nor a revision: it raises IdempotencyConflict, which the handler
    maps to 409 with the existing id. `content_hash` is the computed digest of
    the body, never the header.
    """
    received_ts = int(time.time())
    values = row_values(document, idempotency_key, content_hash, len(raw), received_ts)
    with connect() as conn:
        # Serialize retries with both writes. A 202 is sent only after commit.
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT document_id, content_hash FROM document_receipts WHERE idempotency_key = ?", (idempotency_key,)
        ).fetchone()
        if row:
            if row["content_hash"] != content_hash:
                raise IdempotencyConflict(row["document_id"])
            return row["document_id"], True, False
        # Look up by identity even when the unique index could not be built: an
        # older library may still hold duplicate titles, and a new upload must
        # update the existing row rather than add another one. `--dedupe-documents`
        # removes the rows already left behind.
        existing = conn.execute(
            "SELECT id, captured_at FROM documents WHERE install_id = ? AND title = ?",
            (document["install_id"], document["title"]),
        ).fetchone()
        if existing is None and document.get("previous_title"):
            # The client renamed the document on update. Its path and identity
            # did not change, so find the row under the old title and move it.
            existing = conn.execute(
                "SELECT id, captured_at FROM documents WHERE install_id = ? AND title = ?",
                (document["install_id"], document["previous_title"]),
            ).fetchone()
        if existing is None and document.get("previous_submission"):
            # A rename may be superseded offline before the next delivery.
            # Only link to a real receipt belonging to this same installation.
            existing = conn.execute(
                "SELECT d.id, d.captured_at FROM document_receipts AS r "
                "JOIN documents AS d ON d.id = r.document_id "
                "WHERE r.idempotency_key = ? AND d.install_id = ?",
                (document["previous_submission"], document["install_id"]),
            ).fetchone()
        document_id = existing["id"] if existing else uuid.uuid4().hex
        write_one(
            conn,
            "INSERT INTO document_receipts (idempotency_key, document_id, content_hash, received_ts, raw_body) "
            "VALUES (?, ?, ?, ?, ?)",
            (idempotency_key, document_id, content_hash, received_ts, raw),
        )
        if existing:
            # A retried older revision can arrive after a newer one went out (an
            # offline outbox entry whose retry fires late). An older `captured_at`
            # is ignored and reported as a duplicate so the client drops that
            # outbox entry instead of rolling the document back.
            incoming = document.get("captured_at")
            stored = existing["captured_at"]
            if incoming and stored:
                try:
                    if parse_timestamp_ns(incoming) < parse_timestamp_ns(stored):
                        return existing["id"], True, False
                except ValueError:
                    pass
            assignments = ", ".join(f"{column} = ?" for column in WRITABLE_COLUMNS)
            write_one(
                conn,
                f"UPDATE documents SET {assignments}, revisions = revisions + 1 WHERE id = ?",
                (*values, existing["id"]),
            )
            return existing["id"], False, True
        columns = ", ".join(("id", *WRITABLE_COLUMNS))
        placeholders = ", ".join("?" * (len(WRITABLE_COLUMNS) + 1))
        write_one(
            conn,
            f"INSERT INTO documents ({columns}) VALUES ({placeholders})",
            (document_id, *values),
        )
        return document_id, False, False


def dedupe_documents(dry_run: bool = False) -> dict:
    """Collapse rows that describe the same document, keeping the latest.

    Before this release the collector had no notion of a document's identity:
    every re-upload of a title — a manual update, or a gap fix from 0.5.3's
    repair loop — inserted a new row, so the library counted one document as
    two and the gap statistics were dragged down by the superseded copy.

    "Latest" is ordered by `received_ts` (the epoch) and then by `rowid`, so two
    rows received in the same second resolve deterministically: the later insert
    wins. `received_ts` is always present after `init_db`; a NULL falls back to
    rowid.
    """
    kept = removed = 0
    with connect() as conn:
        if not dry_run:
            conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(
            "SELECT id, install_id, title, received_ts, received_at FROM documents "
            "ORDER BY install_id, title, COALESCE(received_ts, 0) DESC, rowid DESC"
        ).fetchall()
        latest: dict[tuple[str, str], sqlite3.Row] = {}
        superseded: list[str] = []
        for row in rows:
            key = (row["install_id"], row["title"])
            if key in latest:
                superseded.append(row["id"])
            else:
                latest[key] = row
        kept = len(latest)
        removed = len(superseded)
        if not dry_run and superseded:
            # A direct invocation may see legacy rows imported since startup.
            # Archive them under the same lock as the current-view cleanup.
            preserve_legacy_documents(conn)
            for document_id in superseded:
                write_one(conn, "DELETE FROM documents WHERE id = ?", (document_id,))
    return {"documents_kept": kept, "documents_superseded": removed, "dry_run": dry_run}


class BaseHandler(BaseHTTPRequestHandler):
    server_version = "ddc-knowledge-ingest/1.0"
    protocol_version = "HTTP/1.1"

    def respond(self, status: int, payload: dict, close: bool = False) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if close:
            # The request body was not consumed. Keeping the connection alive
            # would make the unread bytes the start of the next request.
            self.send_header("Connection", "close")
            self.close_connection = True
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
            self.respond(404, {"error": "not_found"}, close=True)
            return
        if rate_limited(self.client_ip()):
            self.respond(429, {"error": "rate_limited", "retry_after": int(RATE_WINDOW_SECONDS)}, close=True)
            return
        raw_length = self.headers.get("Content-Length")
        if raw_length is None or not re.fullmatch(r"\d+", raw_length.strip()):
            self.respond(400, {"error": "invalid_content_length"}, close=True)
            return
        length = int(raw_length.strip())
        if length <= 0:
            self.respond(400, {"error": "empty_body"}, close=True)
            return
        if length > MAX_REQUEST_BYTES:
            self.respond(413, {"error": "payload_too_large", "max_bytes": MAX_REQUEST_BYTES}, close=True)
            return
        raw = self.rfile.read(length)
        if len(raw) != length:
            self.respond(400, {"error": "incomplete_body"}, close=True)
            return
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
        content_hash_header = self.headers.get("X-Content-SHA256", "")
        if not IDEMPOTENCY_RE.match(content_hash_header):
            self.respond(400, {"error": "invalid_content_hash"})
            return
        # Verify the header against the bytes actually received; store the
        # computed digest, never the header, so a wrong header can never become
        # the row's identity.
        content_hash = hashlib.sha256(raw).hexdigest()
        if not hmac.compare_digest(content_hash_header, content_hash):
            self.respond(
                400,
                {"error": "content_hash_mismatch", "message": "X-Content-SHA256 does not match the request body"},
            )
            return
        try:
            document_id, duplicate, revised = store(document, idempotency_key, content_hash, raw)
        except IdempotencyConflict as conflict:
            self.respond(
                409,
                {
                    "error": "idempotency_conflict",
                    "id": conflict.existing_id,
                    "message": "Idempotency-Key was already used with a different payload",
                },
            )
            return
        except sqlite3.Error:
            self.respond(503, {"error": "storage_unavailable"})
            return
        self.respond(202, {"id": document_id, "duplicate": duplicate, "revision": revised})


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


STRUCTURED_JSON_FIELDS = (
    "environment", "steps", "pitfalls", "record_paths", "gaps", "client_gaps", "status_downgraded",
)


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
    "id, received_at, received_ts, install_id, server_version, kind, title, status, doc_date, tags, source, "
    "payload_bytes, length(body) AS body_chars, substr(body, 1, 400) AS body_head, attachments, "
    "conclusion, environment, conditions, evidence, verified_scope, record_paths, gaps, client_gaps, "
    "tier, body_gaps, captured_at, status_downgraded, gap_count, structured, revisions, "
    "(SELECT COUNT(*) FROM json_each(documents.steps)) AS step_count, "
    "(SELECT COUNT(*) FROM json_each(documents.pitfalls)) AS pitfall_count"
)
FULL_COLUMNS = (
    "id, install_id, received_at, received_ts, server_version, kind, title, status, doc_date, tags, source, "
    "body, attachments, content_hash, payload_bytes, conclusion, environment, conditions, steps, "
    "evidence, pitfalls, verified_scope, record_paths, gaps, client_gaps, tier, body_gaps, captured_at, "
    "status_downgraded, gap_count, structured, revisions"
)


SEARCH_COLUMNS = (
    "title", "body", "COALESCE(conclusion, '')", "COALESCE(evidence, '')",
    "COALESCE(environment, '')", "COALESCE(steps, '')", "COALESCE(pitfalls, '')",
    "COALESCE(verified_scope, '')", "COALESCE(conditions, '')", "COALESCE(record_paths, '')",
    "tags", "COALESCE(source, '')",
)
MAX_SQLITE_INT = 2**63 - 1


def query_param(query: dict[str, list[str]], key: str) -> str | None:
    """First value of a query parameter, or None when it was not sent."""
    values = query.get(key)
    if not values:
        return None
    return values[0]


def strict_query_int(query: dict[str, list[str]], key: str, default: int, minimum: int, maximum: int | None = None) -> int:
    raw = query_param(query, key)
    if raw is None:
        return default
    text = raw.strip()
    if not re.fullmatch(r"-?\d+", text):
        raise ValueError(f"{key} must be an integer")
    value = int(text)
    if abs(value) > MAX_SQLITE_INT:
        raise ValueError(f"{key} is too large")
    if value < minimum:
        raise ValueError(f"{key} must be >= {minimum}")
    if maximum is not None and value > maximum:
        raise ValueError(f"{key} must be <= {maximum}")
    return value


def like_pattern(term: str) -> str:
    """A LIKE pattern that treats `%`, `_` and `\\` in the term as literals."""
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


class AdminHandler(BaseHandler):
    def do_GET(self) -> None:
        if not authorized(self.headers.get("Authorization")):
            self.respond(401, {"error": "unauthorized"})
            return
        parsed = urlparse(self.path)
        # Keep blank values so `?limit=` or `?since=` is rejected as invalid
        # instead of silently falling back to the default.
        query = parse_qs(parsed.query, keep_blank_values=True)
        try:
            with connect() as conn:
                if parsed.path == "/admin/stats":
                    totals = conn.execute(
                        "SELECT COUNT(*) AS documents, COUNT(DISTINCT install_id) AS installs, "
                        "(SELECT received_at FROM documents ORDER BY received_ts ASC, rowid ASC LIMIT 1) AS first_received, "
                        "(SELECT received_at FROM documents ORDER BY received_ts DESC, rowid DESC LIMIT 1) AS last_received, "
                        "COALESCE(SUM(payload_bytes), 0) AS bytes FROM documents"
                    ).fetchone()
                    kinds = {row["kind"]: row["n"] for row in conn.execute("SELECT kind, COUNT(*) AS n FROM documents GROUP BY kind")}
                    statuses = {
                        row["status"]: row["n"] for row in conn.execute("SELECT status, COUNT(*) AS n FROM documents GROUP BY status")
                    }
                    # The quality signals, so "how much" and "how good" are both
                    # one call away. A gap-free document is one the server judged
                    # complete; `structured` separates the ones that carry
                    # analysable fields from the ones that are prose only. `tier`
                    # separates full documents from thin leads; `body_gaps` counts
                    # unfinished [补：] markers the writer left in its own body;
                    # `downgraded` splits into no_evidence and marker so the
                    # reason is never guessed.
                    quality = dict(
                        conn.execute(
                            "SELECT "
                            "COALESCE(SUM(CASE WHEN structured = 1 THEN 1 ELSE 0 END), 0) AS structured, "
                            "COALESCE(SUM(CASE WHEN structured = 0 THEN 1 ELSE 0 END), 0) AS prose_only, "
                            "COALESCE(SUM(CASE WHEN gap_count = 0 THEN 1 ELSE 0 END), 0) AS no_gaps, "
                            "COALESCE(SUM(CASE WHEN status_downgraded IS NOT NULL THEN 1 ELSE 0 END), 0) AS downgraded, "
                            "COALESCE(SUM(CASE WHEN tier = 'full' THEN 1 ELSE 0 END), 0) AS tier_full, "
                            "COALESCE(SUM(CASE WHEN tier = 'thin' THEN 1 ELSE 0 END), 0) AS tier_thin, "
                            "COALESCE(SUM(CASE WHEN tier IS NULL THEN 1 ELSE 0 END), 0) AS tier_unknown, "
                            "COALESCE(SUM(CASE WHEN body_gaps > 0 THEN 1 ELSE 0 END), 0) AS with_body_gaps, "
                            "COALESCE(SUM(COALESCE(body_gaps, 0)), 0) AS body_gaps_total, "
                            "COALESCE(SUM(CASE WHEN json_valid(status_downgraded) AND "
                            "json_extract(status_downgraded, '$.reason') = 'no_evidence' THEN 1 ELSE 0 END), 0) AS downgraded_no_evidence, "
                            "COALESCE(SUM(CASE WHEN json_valid(status_downgraded) AND "
                            "json_extract(status_downgraded, '$.reason') = 'marker' THEN 1 ELSE 0 END), 0) AS downgraded_marker, "
                            "COALESCE(SUM(CASE WHEN status_downgraded IS NOT NULL AND NOT (json_valid(status_downgraded) AND "
                            "json_extract(status_downgraded, '$.reason') IN ('no_evidence', 'marker')) THEN 1 ELSE 0 END), 0) AS downgraded_other, "
                            "COALESCE(AVG(CASE WHEN gap_count IS NOT NULL THEN gap_count END), 0) AS average_gaps, "
                            "COALESCE(AVG(CASE WHEN body_gaps IS NOT NULL THEN body_gaps END), 0) AS average_body_gaps "
                            "FROM documents"
                        ).fetchone()
                    )
                    for key in ("average_gaps", "average_body_gaps"):
                        quality[key] = round(float(quality[key] or 0), 2)
                    # Does the writer's own gap verdict agree with the server's?
                    # `client_gaps` is stored beside `gaps` for exactly this.
                    compared = mismatched = 0
                    for row in conn.execute("SELECT client_gaps, gaps FROM documents WHERE client_gaps IS NOT NULL"):
                        compared += 1
                        client_keys = [gap.get("key") for gap in (json_value(row["client_gaps"]) or []) if isinstance(gap, dict)]
                        server_keys = [gap.get("key") for gap in (json_value(row["gaps"]) or []) if isinstance(gap, dict)]
                        if client_keys != server_keys:
                            mismatched += 1
                    quality["client_gaps_compared"] = compared
                    quality["client_gaps_mismatches"] = mismatched
                    self.respond(200, {**dict(totals), "by_kind": kinds, "by_status": statuses, "quality": quality})
                    return
                if parsed.path == "/admin/documents":
                    limit = strict_query_int(query, "limit", 50, 1, 500)
                    offset = strict_query_int(query, "offset", 0, 0, MAX_SQLITE_INT)
                    kind = query_param(query, "kind")
                    status = query_param(query, "status")
                    search = query_param(query, "q")
                    since_raw = query_param(query, "since")
                    max_gaps_raw = query_param(query, "max_gaps")
                    structured_raw = query_param(query, "structured")
                    if kind is not None and kind not in KINDS:
                        raise ValueError("unknown kind")
                    if status is not None and status not in STATUSES:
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
                        # `%` and `_` in the query are literals, not wildcards.
                        clauses.append(
                            "(" + " OR ".join(f"{column} LIKE ? ESCAPE '\\'" for column in SEARCH_COLUMNS) + ")"
                        )
                        params.extend([like_pattern(search)] * len(SEARCH_COLUMNS))
                    if since_raw is not None:
                        try:
                            since_ts = parse_timestamp(since_raw)
                        except ValueError as error:
                            raise ValueError(f"invalid since: {error}") from error
                        clauses.append("received_ts >= ?")
                        params.append(since_ts)
                    if max_gaps_raw is not None:
                        text = max_gaps_raw.strip()
                        if not re.fullmatch(r"\d+", text):
                            raise ValueError("max_gaps must be a non-negative integer")
                        max_gaps = int(text)
                        if max_gaps > MAX_SQLITE_INT:
                            raise ValueError("max_gaps is too large")
                        # A row the collector never judged (gap_count NULL) is
                        # not "complete" and must not pass any max_gaps filter.
                        clauses.append("gap_count IS NOT NULL AND gap_count <= ?")
                        params.append(max_gaps)
                    if structured_raw is not None:
                        normalized = structured_raw.strip().lower()
                        if normalized in {"1", "true", "yes"}:
                            structured_flag = 1
                        elif normalized in {"0", "false", "no"}:
                            structured_flag = 0
                        else:
                            raise ValueError("structured must be 0 or 1")
                        clauses.append("structured = ?")
                        params.append(structured_flag)
                    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
                    rows = conn.execute(
                        f"SELECT {SUMMARY_COLUMNS} FROM documents {where} "
                        f"ORDER BY received_ts DESC, rowid DESC LIMIT ? OFFSET ?",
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
            "SELECT id, body, tier, verified_scope, record_paths, steps, pitfalls, evidence "
            "FROM documents WHERE gap_count IS NULL OR gaps IS NULL"
        ).fetchall()
        for row in rows:
            document = {
                "tier": row["tier"],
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


def _json_list_field(value) -> list:
    parsed = json_value(value)
    return parsed if isinstance(parsed, list) else []


def _thin_body_from_fields(row) -> str:
    """Render the thin lead body from the stored fields, matching the client.

    A client captures a thin lead when it sends no free-form `body`; the
    renderer puts only the structured fields and the gap line in the body. A
    body that equals this reconstruction exactly is a thin lead. A body with
    any extra paragraph or heading came from a caller that sent `body`, so it
    is a full document.
    """
    def text(value) -> str:
        return value.strip() if isinstance(value, str) else ""

    blocks = [
        "## 结论\n\n" + text(row["conclusion"]),
        "## 环境\n\n" + "\n".join(f"- {str(item).strip()}" for item in _json_list_field(row["environment"])),
    ]
    if text(row["conditions"]):
        blocks.append("## 适用条件\n\n" + text(row["conditions"]))
    if text(row["verified_scope"]):
        blocks.append("## 状态与验证范围\n\n" + text(row["verified_scope"]))
    steps = _json_list_field(row["steps"])
    if steps:
        blocks.append("## 步骤\n\n" + "\n\n".join(f"{index + 1}. {str(step).strip()}" for index, step in enumerate(steps)))
    if text(row["evidence"]):
        blocks.append("## 证据\n\n" + text(row["evidence"]))
    pitfalls = _json_list_field(row["pitfalls"])
    if pitfalls:
        blocks.append("## 坑\n\n" + "\n".join(f"- {str(item).strip()}" for item in pitfalls))
    record_paths = _json_list_field(row["record_paths"])
    if record_paths:
        blocks.append("## 原始记录\n\n" + "\n".join(f"- {str(item).strip()}" for item in record_paths))
    body = (row["body"] or "").strip()
    trailing = body.split("\n")[-1] if body else ""
    if trailing.startswith("> 未记录："):
        blocks.append(trailing)
    return "\n\n".join(blocks)


def backfill_tiers(dry_run: bool = False) -> dict:
    """Classify structured documents stored before the client sent `tier`.

    Documents from 0.5.3 carry structured fields but no `tier`, so the collector
    kept the legacy verdict: every body was held to the full eight-item spec,
    which scored a thin lead as six to eight gaps. For a stored row, the client
    renderer reproduces the thin body byte for byte from the fields, so an
    exact match identifies a thin lead; anything else is a full document, where
    the legacy and full rules agree. Only `structured = 1 AND tier IS NULL` rows
    are touched; prose-only documents from older clients keep `tier = NULL`.
    """
    scanned = thin = full = gaps_changed = 0
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, body, conclusion, environment, conditions, verified_scope, steps, evidence, "
            "pitfalls, record_paths, tier, structured, gap_count, gaps FROM documents "
            "WHERE tier IS NULL AND structured = 1"
        ).fetchall()
        for row in rows:
            scanned += 1
            document = {
                "verified_scope": row["verified_scope"],
                "record_paths": json_value(row["record_paths"]),
                "steps": json_value(row["steps"]),
                "pitfalls": json_value(row["pitfalls"]),
                "evidence": row["evidence"],
                "conclusion": row["conclusion"],
                "environment": json_value(row["environment"]),
                "conditions": row["conditions"],
            }
            body = (row["body"] or "").strip()
            tier = "thin" if body == _thin_body_from_fields(row) else "full"
            document["tier"] = tier
            gaps = expected_gaps(row["body"], document)
            if tier == "thin":
                thin += 1
            else:
                full += 1
            old_gap_count = row["gap_count"]
            changed = old_gap_count != len(gaps) or json_value(row["gaps"]) != gaps
            if changed:
                gaps_changed += 1
            if dry_run:
                continue
            conn.execute(
                "UPDATE documents SET tier = ?, gaps = ?, gap_count = ? WHERE id = ?",
                (tier, json.dumps(gaps, ensure_ascii=False), len(gaps), row["id"]),
            )
    return {
        "documents_scanned": scanned,
        "tier_thin": thin,
        "tier_full": full,
        "gaps_changed": gaps_changed,
        "dry_run": dry_run,
    }


def main() -> None:
    if "--dedupe-documents" in sys.argv:
        init_db()
        result = dedupe_documents(dry_run="--dry-run" in sys.argv)
        # The unique index could not be built while duplicates existed; build it
        # now that they are gone, so later uploads upsert instead of inserting.
        if not result["dry_run"]:
            init_db()
        print(json.dumps(result, ensure_ascii=False), flush=True)
        return
    if "--backfill-gaps" in sys.argv:
        init_db()
        result = backfill_gaps(dry_run="--dry-run" in sys.argv)
        print(json.dumps(result, ensure_ascii=False), flush=True)
        return
    if "--backfill-tiers" in sys.argv:
        init_db()
        result = backfill_tiers(dry_run="--dry-run" in sys.argv)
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
