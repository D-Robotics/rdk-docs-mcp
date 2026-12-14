# Knowledge collector

The server side of the anonymous knowledge upload in `rdk-docs-mcp`. Every
captured document that leaves a user's machine arrives here; this is the only
place that sees what was collected across installs.

| File | What it is |
|---|---|
| `ingest.py` | The whole service. Python standard library only, one SQLite file. |
| `test_ingest.py` | Its test suite. Hermetic by default (built-in old-schema fixture), optionally pointed at an external snapshot. |
| `read-token.py` | Issue / list / revoke read tokens. The clear-text token is printed once; the store holds only sha256 digests. |
| `deploy.sh` | Deploy `ingest.py` (and `read-token.py`) to the host, with backups, a WAL-safe database copy, a health check and rollback. |

## What it stores

`POST /v1/documents` (behind nginx TLS, proxied from `127.0.0.1:4194`) takes one
document and is idempotent on the `Idempotency-Key` header. `GET /healthz` is
the liveness probe.

The read surface is bound to `127.0.0.1:4195`, exposed by nginx only under
`/knowledge-ingest/read/`, and every route requires
`Authorization: Bearer <token>`:

```
GET /admin/stats
GET /admin/documents?limit=&offset=&kind=&status=&q=&since=&max_gaps=&structured=
GET /admin/documents/<id>
```

## Write contract

Headers on every `POST /v1/documents`:

| Header | Rule |
|---|---|
| `Idempotency-Key` | 64 lowercase hex characters. The same key with the same content hash is a duplicate (`202`, `duplicate: true`); the same key with a different content hash is a conflict (`409 idempotency_conflict`, with the existing `id`). |
| `X-Content-SHA256` | 64 lowercase hex characters, and it must equal `sha256(raw request body)`. A mismatch is `400 content_hash_mismatch`. The computed digest is stored, never the header. |

The response is `202 {"id", "duplicate", "revision"}` (or `400`/`409`/`503`).
Request bodies are never logged.

### Request limits

Boundaries are wider than the client's own so that a document which grew while
its host names / user paths / private IPs were redacted still fits: the client
caps title at 120, body at 60k, attachment content at 1MB before redaction.
`MAX_DOC_BODY` is 450,000 characters (rendered body) and `MAX_REQUEST_BYTES` is
48 MiB; nginx's `client_max_body_size` for `/knowledge-ingest/` must be at
least `48m` or nginx answers 413 before this service sees the request.

| Field | Limit |
|---|---|
| request body | 48 MiB (`MAX_REQUEST_BYTES = 48 * 1024 * 1024`) |
| `body` | required, non-empty, ≤ 450,000 characters (rendered markdown) |
| `title` | 1–256 characters |
| `source` | ≤ 512 characters |
| `captured_at` | ≤ 40 characters, optional; used only to ignore an older late revision, never for ordering |
| `previous_title` | ≤ 256 characters, optional; the old title when a client update renamed the document, used to keep the same identity row |
| `server_version` | ≤ 32 characters |
| `conclusion` / `conditions` | ≤ 4,000 characters each |
| `verified_scope` | ≤ 2,000 characters |
| `evidence` | ≤ 20,000 characters |
| `environment` | ≤ 20 items × 200 characters |
| `steps` | ≤ 30 items × 8,000 characters |
| `pitfalls` | ≤ 20 items × 2,000 characters |
| `record_paths` | ≤ 10 items × 300 characters |
| `tags` | ≤ 12 items × 40 characters |
| `attachments` | ≤ 20 items; `purpose` ≤ 300 characters; `content` ≤ 2,000,000 UTF-8 bytes each and ≤ 40,000,000 bytes in total |
| `gaps` (client verdict) | ≤ 40 `{key, label}` entries; keys match `^[a-z][a-z0-9_]{0,40}$`; labels ≤ 40 characters |
| `status_downgraded` | `{from, to, reason}`, statuses from `verified`/`unverified`/`draft`, reason ≤ 40 characters |
| `schema` | must be the integer `1` (`true`, `"1"` and `1.0` are refused) |
| `tier` | optional, `thin` or `full` |
| `body_gaps` | optional, non-negative integer (≤ 2^31−1) |
| `date` | optional, `YYYY-MM-DD` |
| `install_id` | 16–64 characters of `[0-9a-fA-F-]` |

The 48 MiB cap applies to the encoded JSON request; the 40 MB attachment cap is
on raw UTF-8 content. Heavy JSON escaping or multi-byte text can make the
encoded request larger than the raw content, in which case nginx or the
collector answers 413 (`payload_too_large`).

Every string must be valid UTF-8. A lone surrogate escape (`"\ud800"`) is
refused as `400 invalid_document` instead of failing while the response is
encoded.

Attachment names follow the client's file-name rule: 1–120 characters, no `/`,
`\`, backtick, control character (including C1) or line/paragraph separator,
not starting with `.`, not `..`; spaces, brackets and Unicode are allowed and
kept. The name is trimmed before validation.

The body remains required and non-empty, as before. A thin document still sends
its rendered markdown (`## 结论` / `## 环境` at least); `tier: "thin"` is what
tells the collector that the writer had no free-form body, so the six-section
rule does not apply.

## Structured payload, tier and gaps

`validate` accepts, bounds and stores `previous_title` separately from the
structured block (it is not a stored column; it only resolves the identity row).
`validate_structured` accepts, bounds and stores `conclusion`, `environment`,
`conditions`, `steps`, `evidence`, `pitfalls`, `verified_scope`, `record_paths`,
`gaps` and `status_downgraded`, plus `tier` and `body_gaps`. All are optional: a
document from an older client carries none and still stores, with the columns
left `NULL` — which the read surface reports as `null`, distinct from an empty
list. `null` means "the writer never sent the field".

New columns added in 0.5.4: `tier TEXT`, `body_gaps INTEGER`, `client_gaps TEXT`
(the writer's own `gaps` list, kept for comparison), `captured_at TEXT` and
`received_ts INTEGER` (epoch seconds of receipt). `received_at` keeps its
human-readable form. `revisions` (from the identity release) counts rewrites.

`structured` is `1` when any of `conclusion`, `environment`, `conditions`,
`steps`, `evidence`, `pitfalls`, `verified_scope`, `record_paths`, `tier`,
`body_gaps` or `status_downgraded` is non-empty/truthy; `body_gaps: 0` alone is
not structured. A document written by a client before the structured release is
`structured = 0` (prose-only).

### The collector's own gap verdict

The client's `gaps` list is stored as `client_gaps` for comparison, but
`expected_gaps()` recomputes `gaps` and `gap_count` from the body and the
fields. The rule follows the writer's `tier`:

- `tier = "thin"`: only `steps`, `pitfalls` and `evidence` are checked; the two
  fields and the six sections do not apply because there was no free-form body.
- `tier = "full"`: `verified_scope`, `record_paths` and the six sections.
- no `tier` (an older client): the legacy rule — `verified_scope`,
  `record_paths`, and then the six sections when the body is non-empty (or the
  three thin fields when it is empty). Old-client semantics are unchanged.

The six-section rule is shared with the client and covered by the same fixture
(`mcp/src/fixtures/knowledge-gap-cases.json`):

1. Fences: up to 3 leading spaces then 3+ backticks or tildes open a fence; it
   closes on the same character at least as long with only whitespace after. A
   backtick fence's info string may not contain a backtick. An unclosed fence
   runs to the end of the body. Fenced lines are never headings (so a `##` in a
   code block cannot satisfy a section), but they are content of the section
   that contains them.
2. A heading is `^(#{1,6})[ \t\u3000]+(.+?)\s*$` outside fences — full-width
   space U+3000 after `#` is accepted for Chinese markdown.
3. The heading text is cleaned repeatedly: strip whitespace, leading/trailing
   `*`, `_`, backtick, `~`, list markers, leading numbering (`1.`, `1、`,
   `（一）`, `第1步` …) and punctuation before comparing.
4. A section matches when the cleaned heading equals a synonym or starts with
   one. Names of 4+ characters match as a prefix (`故障速查` matches
   `故障速查表`); short synonyms (`反例`, `排错`, `为什么`) only match when the
   heading is exactly the name or the next character is whitespace or one of
   `: ： ( （ - —`. So `为什么本文没有故障速查` and `排错指南` are not sections.
5. A section runs from its heading to the next heading of the same or higher
   level, so subheadings and fenced examples count as content. The content must
   be non-empty after trimming; an empty heading does not satisfy the gap;
   `不适用` is content and satisfies it. If a section appears more than once,
   one non-empty occurrence is enough.

`body_gaps` is carried as the writer sent it (count of `[补：]` / `[补:]`
markers left in the writer's own body); the collector does not recompute it.
`client_gaps` vs `gaps` comparison appears in `GET /admin/stats` as
`quality.client_gaps_compared` and `quality.client_gaps_mismatches`.

## Document identity (one document, one row)

A document is identified by `(install_id, title)`. The client refuses to archive
a second document under a title it already holds, so a re-upload of a title is a
**revision of the same document**, not a new one — which is precisely what the
0.5.3 gap-repair loop produces when it fills in what the first upload was
missing.

This used to be the opposite: every re-upload inserted a row, because identity
was `idempotency_key` built from the content hash, and a gap fix changes the
content. One document became two rows in the library, the superseded copy
dragged down the gap statistics, and the document count overstated how much
knowledge existed.

- `store()` upserts on `(install_id, title)` when the unique index exists; the
  document's `id` is kept across revisions so a reader that bookmarked it still
  finds it, and `revisions` is the revision number (1 for the first upload, incremented by each rewrite). All writable
  columns are updated, including `tier`, `body_gaps`, `client_gaps`,
  `captured_at`, `received_ts` and the new `idempotency_key`/`content_hash`.
- The response tells the cases apart: `duplicate: true` means this exact
  payload was already stored; `revision: true` means it replaced an existing
  document; a byte-identical payload never bumps `revisions`.
- Same `Idempotency-Key` with a different body is a `409 idempotency_conflict`
  with the existing `id`; it is neither a duplicate nor a revision.
- Revisions are ordered by `captured_at` when both sides carry it: an older
  payload that arrives after a newer revision (for example an offline outbox
  entry whose retry fires late) is ignored and reported as `duplicate: true`
  instead of rolling the document back. Legacy payloads without `captured_at`
  keep the previous last-write-wins behaviour.

### Collapsing duplicates an older collector left behind

`init_db()` tries to create `idx_documents_identity`. If the library already holds
duplicate titles the index cannot be built; the service still starts, prints a
warning, and keeps inserting. Collapse them, then the index builds on the next
start:

```sh
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/ingest.py --dedupe-documents --dry-run   # count only
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/ingest.py --dedupe-documents
```

It keeps the newest row of each document and deletes the superseded ones.
"Newest" is ordered by `received_ts`, then `rowid`, so two rows received in the
same second resolve deterministically (the later insert wins) instead of
depending on an unstable sort. Stop the service first if you want no chance of
an upload landing mid-run. Applied to the live collector: 48 rows became 41,
seven superseded copies removed, and the surviving 0.5.3 document is the
complete one.

## Backfilling tiers for documents stored before 0.5.4

The client started sending `tier` (`thin` or `full`) in 0.5.4. Documents
uploaded by 0.5.3 kept `tier = NULL`, so the collector held all of them to the
legacy eight-item rule: a thin lead was stored with six to eight gaps even
though the client judged it by `steps` / `pitfalls` / `evidence`.

`--backfill-tiers` classifies only `structured = 1 AND tier IS NULL` rows. For
each row it renders the thin body from the stored fields exactly as the client
does; a byte-identical body is a thin lead (`tier = thin`, gaps recomputed with
the thin rule), anything else is a full document (`tier = full`, gaps
recomputed with the full rule, which agrees with the legacy rule). Prose-only
documents from 0.5.0–0.5.2 have `structured = 0` and are left as `tier = NULL`.

```sh
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/ingest.py --backfill-tiers --dry-run
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/ingest.py --backfill-tiers
```

The command is idempotent (a second run scans nothing) and never touches a
body. `--dry-run` still runs `init_db()` for column migration, as
`--backfill-gaps --dry-run` does. Applied to the live collector on 2026-12-15:
112 structured rows were scanned, 22 thin leads were reclassified and their
gap counts corrected from 6–8 to 0–2, and 90 full documents stayed unchanged.

## Migration

`init_db()` is idempotent and runs on every start: it creates the table if it is
missing, then adds any column from `STRUCTURED_COLUMNS` that is not there yet
(including `revisions`, `tier`, `body_gaps`, `client_gaps`, `captured_at` and
`received_ts`), then backfills `received_ts` for old rows from `received_at`
(the epoch, parsed with UTC offsets; an unparseable value becomes 0 and prints a
warning), and creates the indexes. An existing database is migrated in place on
the first start after an upgrade; no downtime, no dump-and-reload.

Documents stored before the gap verdict existed have `gap_count`/`gaps` as
`NULL`. Fill them once with:

```sh
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/ingest.py --backfill-gaps --dry-run   # count only
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/ingest.py --backfill-gaps
```

`--backfill-gaps` recomputes `gaps`/`gap_count` with `expected_gaps()` (using
`tier`, or the legacy rule for rows without one). It never touches a body and
never sets `structured = 1`: it fills the columns the server derives, and leaves
the writer's own fields as they were. It is idempotent, so running it twice
costs one query and writes nothing. Note that both modes call `init_db()` first,
so `--dry-run` still migrates the schema (new columns, `received_ts` backfill);
it only skips writing the gap verdict.

## Read surface

`GET /admin/stats` returns:

- `documents`, `installs`, `first_received`, `last_received` (their
  `received_at`), `bytes`, `by_kind`, `by_status`.
- `first_received`/`last_received` are picked by `received_ts` ordering, not by
  comparing timestamp strings.
- `quality`: `structured`, `prose_only`, `no_gaps`, `downgraded`,
  `average_gaps`, `tier_full`, `tier_thin`, `tier_unknown`, `with_body_gaps`,
  `body_gaps_total`, `average_body_gaps`, `downgraded_no_evidence`,
  `downgraded_marker`, `downgraded_other`, `client_gaps_compared`,
  `client_gaps_mismatches`.
  `downgraded` counts documents whose status the client lowered from `verified`
  to `unverified`; it is split into `downgraded_no_evidence` (no evidence, no
  non-empty attachment, no fenced code in the body) and `downgraded_marker`
  (contained `[待验证]` or `[补：]`/`[补:]`), with `downgraded_other` catching
  any other reason a client might send.

`GET /admin/documents`:

- Order: `received_ts DESC, rowid DESC` (newest receipt first).
- Parameters are validated strictly; an invalid value is `400 bad_request`
  instead of being clamped or silently coerced:
  - `limit`: integer 1–500 (default 50); `offset`: integer ≥ 0 (default 0).
  - `kind` / `status`: must be a known value; a blank value is rejected.
  - `max_gaps`: non-negative integer; matches only rows with
    `gap_count IS NOT NULL AND gap_count <= max_gaps`, so a row the collector
    never judged is excluded from every `max_gaps` filter (including `0`).
  - `structured`: `0`/`1` (also accepts `true`/`false`/`yes`/`no` for older
    callers); blank or anything else is rejected.
  - `since`: ISO 8601 with `Z` or an offset (`+08:00`, `+0800`; a timestamp
    without an offset is UTC), or epoch seconds/milliseconds (≥ 1e11 is read as
    milliseconds). Compared with `received_ts >= ?` — the collector's receipt
    time, not the writer's `captured_at`. Invalid values are `400 bad_request`,
    and a `+` that arrives as a space in an unencoded query string is still
    accepted as the offset.
  - `q`: literal substring match over `title`, `body`, `conclusion`, `evidence`,
    `environment`, `steps`, `pitfalls`, `verified_scope`, `conditions`,
    `record_paths`, `tags` and `source`. `%`, `_` and `\` in the query are
    escaped (`LIKE ? ESCAPE '\'`), so they match literally. A blank `q` is
    ignored (lists everything).
- A summary carries: `id`, `received_at`, `received_ts`, `install_id`,
  `server_version`, `kind`, `title`, `status`, `doc_date`, `tags`, `source`,
  `payload_bytes`, `body_chars`, `body_head` (first 400 characters),
  `attachment_count`, `conclusion`, `environment`, `conditions`, `evidence`,
  `verified_scope`, `record_paths`, `gaps`, `client_gaps`, `tier`, `body_gaps`,
  `captured_at`, `status_downgraded`, `gap_count`, `structured`, `revisions`,
  `step_count`, `pitfall_count`. Attachment contents and the full body are not
  in the list tier.

`GET /admin/documents/<id>` (`<id>` is 32 lowercase hex) returns the full row:
the stored columns including `body`, `attachments` (each `{name, purpose,
content}`) and `content_hash`, plus the stored structured fields. It does not
return the list-only fields `body_chars`, `body_head`, `attachment_count`,
`step_count` or `pitfall_count`. Unknown routes and bad/missing ids are `404
not_found`; a missing or wrong token is `401 unauthorized`.

## Tests

The suite is hermetic by default: it builds an old-schema database fixture in a
temp dir (rows that predate all structured columns, including duplicate titles —
one pair at different receipt times, one pair in the same second), writes a
temporary token store with a suite token, boots the real `IngestHandler` and
`AdminHandler` on ephemeral loopback ports, and removes everything on exit. It
does not read `/tmp/knowledge-snapshot.db` or `/tmp/read-tokens.json` unless you
ask it to.

```sh
python3 test_ingest.py            # system Python 3.9
/opt/homebrew/bin/python3.12 test_ingest.py
```

To run the same suite against a copy of a real database instead, point
`SNAPSHOT` / `TOKENS` at it; the suite then adapts its assertions to whatever
rows are present:

```sh
# on the host: checkpoint first so the copy has no missing WAL writes
sudo python3 -c 'import sqlite3; c=sqlite3.connect("/data/ddc-knowledge/knowledge.db"); c.execute("PRAGMA wal_checkpoint(TRUNCATE)"); c.close()'
sudo cp /data/ddc-knowledge/knowledge.db /tmp/knowledge-snapshot.db
sudo cp /data/ddc-knowledge/read-tokens.json /tmp/read-tokens.json
sudo chown $(id -un):$(id -gn) /tmp/knowledge-snapshot.db /tmp/read-tokens.json

SNAPSHOT=/tmp/knowledge-snapshot.db TOKENS=/tmp/read-tokens.json \
  python3 test_ingest.py
```

Coverage (76 tests): migration adds every column and backfills `received_ts`
across offsets; legacy rows read as `null`/`structured = 0`; revisions keep the
id and update every writable column; dedupe's dry run, idempotency and
`received_ts`/rowid tie-break; hash mismatch, missing/malformed headers and 409
conflict; boundary acceptance/rejection for every field, attachment names,
attachment bytes and totals, `tier`/`body_gaps`; six-section rules both built in
and from the shared `mcp/src/fixtures/knowledge-gap-cases.json`; thin/full/legacy
gap verdicts; body vs field gaps; `client_gaps`; strict list parameters, `since`
timezones/epochs, `LIKE` escaping and q over every structured field; stats
quality signals; early-reject `Connection: close` and keep-alive over raw
sockets; and `read-token.py` issue/list/revoke including live authorization
against the handlers.

The reader (`tools/knowledge-reader/server.mjs`) is not part of this Python
suite; check it with:

```sh
node --check tools/knowledge-reader/server.mjs
```

## Read tokens

`read-token.py` manages `read-tokens.json` in the data directory (override with
`DDC_KNOWLEDGE_DIR` / `DDC_KNOWLEDGE_READ_TOKENS`). The file holds only sha256
digests and is re-read on every request, so revocation is immediate:

```sh
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/read-token.py issue alice     # prints the token once
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/read-token.py list
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/read-token.py revoke alice
```

`issue` refuses a label that already exists; `revoke` deletes every token with
that label. The store is written atomically with mode 600. Run it as a user
that can write `read-tokens.json` (normally `hackathon`). A missing or
unreadable token file denies every request.

## Deploying

```sh
./deploy.sh user@host                 # code + restart + health check
./deploy.sh user@host --backfill      # also run --backfill-gaps and --backfill-tiers after health is green
PUBLIC_HEALTH_URL=https://hackathon.d-robotics.cc/knowledge-ingest/healthz \
  ./deploy.sh user@host               # also probe the public URL through nginx
```

What it does, in order:

1. Uploads `ingest.py` and (when present next to the script) `read-token.py`.
2. Backs up `ingest.py` and `read-token.py` as `*.bak-<stamp>`.
3. Runs `PRAGMA wal_checkpoint(TRUNCATE)` and then copies `knowledge.db` to
   `knowledge.db.bak-<stamp>` — the checkpoint comes first so the copy is not
   missing writes still in the WAL. Backs up `read-tokens.json` too.
4. Installs the new code (`root:root`, 755), clears `__pycache__`, restarts
   `ddc-knowledge-ingest`.
5. Waits for `http://127.0.0.1:4194/healthz` (and `PUBLIC_HEALTH_URL` when set)
   to answer `{"ok": true}` and for the unit to be active.
6. If the restart or a health check fails — or any step before the service is
   proven healthy fails — it restores the previous `ingest.py`/`read-token.py`,
   restarts the service and reports whether the rollback came back up, with the
   backup paths. A failure *after* a healthy start (for example the optional
   backfill) does not roll the code back.
7. With `--backfill`, runs `ingest.py --backfill-gaps` and then
   `ingest.py --backfill-tiers`; otherwise the commands can be run later.

The script deploys only the collector. It does not build, bump, publish or
install the MCP client package.

Back up first if you deploy by hand: `cp ingest.py ingest.py.bak-$(date
+%Y%m%d-%H%M%S)` and the same for `knowledge.db` (after the checkpoint) and
`read-tokens.json`.

nginx must allow the request size the collector accepts:
`client_max_body_size 48m;` on the `/knowledge-ingest/` location (the 0.5.4
collector accepts 48 MiB; the previous 16m limit would reject legitimate
20-attachment documents before they reach `ingest.py`). nginx configuration is
managed on the host, not by `deploy.sh`.

## How it is run

`/etc/systemd/system/ddc-knowledge-ingest.service`, `User=hackathon`,
`Restart=always`, `ProtectSystem=strict` with `ReadWritePaths=/data/ddc-knowledge`
as the only writable path. The data directory holds `knowledge.db`,
`read-tokens.json` and the timestamped backups. The service reads tokens per
request; it does not cache them.
