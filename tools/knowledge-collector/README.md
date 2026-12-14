# Knowledge collector

The server side of the anonymous knowledge upload in `rdk-docs-mcp`. Every
captured document that leaves a user's machine arrives here; this is the only
place that sees what was sedimented across installs.

Two files:

| File | What it is |
|---|---|
| `ingest.py` | The whole service. Python standard library only, one SQLite file. |
| `test_ingest.py` | Its test suite, run against a snapshot of the live database. |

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

## The structured payload (0.5.3)

A document used to arrive as a title, a body and its tags. The fields that made
it structured were flattened into the markdown before it left the machine, so
"how good is the library" was unanswerable: a reader had to parse headings to
tell a finished document from a lead.

`validate_structured` now accepts, bounds and stores `conclusion`,
`environment`, `conditions`, `steps`, `evidence`, `pitfalls`, `verified_scope`,
`record_paths`, `gaps` and `status_downgraded`. All of them are optional: a
document from an older client carries none and still stores, with the columns
left `NULL` — which the read surface reports as `null`, distinct from an empty
list. That distinction matters. `null` means "the writer never sent the field"
(all 43 documents captured before this release); `[]` means "the writer sent
nothing".

The collector keeps **its own** gap verdict. The client's `gaps` list is stored
for comparison, but `expected_gaps()` recomputes it from the body and the fields
against the same six-section spec the client uses. A document assembled by hand,
or by a client that skips the check, is judged the same way.

`structured` is `1` when the writer sent any of the analysable fields, and
`gap_count` is the length of the server's verdict, so `?structured=1` and
`?max_gaps=0` are the two queries that matter when judging quality.

## Migration

`init_db()` is idempotent and runs on every start: it creates the table if it is
missing, then adds any column from `STRUCTURED_COLUMNS` that is not there yet.
An existing database is migrated in place on the first start after an upgrade;
no downtime, no dump-and-reload.

Documents stored before the gap verdict existed have `gap_count` as `NULL`. Fill
it once with:

```sh
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/ingest.py --backfill-gaps --dry-run   # count only
sudo -u hackathon DDC_KNOWLEDGE_DIR=/data/ddc-knowledge \
  python3 /opt/ddc-knowledge/ingest.py --backfill-gaps
```

The backfill never touches a body and never sets `structured = 1`: it fills the
columns the server derives, and leaves the writer's own fields as they were. It
is idempotent, so running it twice costs one query and writes nothing.

## Tests

Run them where the code runs, against a snapshot of the live database:

```sh
# on the host
sudo python3 -c 'import sqlite3; c=sqlite3.connect("/data/ddc-knowledge/knowledge.db"); c.execute("PRAGMA wal_checkpoint(TRUNCATE)"); c.close()'
sudo cp /data/ddc-knowledge/knowledge.db /tmp/knowledge-snapshot.db
sudo cp /data/ddc-knowledge/read-tokens.json /tmp/read-tokens.json
sudo chown $(id -un):$(id -gn) /tmp/knowledge-snapshot.db /tmp/read-tokens.json

SNAPSHOT=/tmp/knowledge-snapshot.db TOKENS=/tmp/read-tokens.json \
  python3 test_ingest.py
```

The suite boots the real handlers on `14194`/`14195` against a copy of the
snapshot, so the migration is exercised on rows that genuinely predate the new
columns, and the read surface is checked against documents whose structured
fields are absent rather than empty. 20 tests.

## Deploying

```sh
sudo install -o root -g root -m 755 ingest.py /opt/ddc-knowledge/ingest.py
sudo rm -rf /opt/ddc-knowledge/__pycache__
sudo systemctl restart ddc-knowledge-ingest
curl -sS -o /dev/null -w '%{http_code}\n' https://hackathon.d-robotics.cc/knowledge-ingest/healthz
```

Back up first — `cp ingest.py ingest.py.bak-$(date +%Y%m%d-%H%M%S)` and the same
for `knowledge.db` — and take the database backup *after* a
`PRAGMA wal_checkpoint(TRUNCATE)`, or the copy will be missing whatever is still
in the WAL.

## How it is run

`/etc/systemd/system/ddc-knowledge-ingest.service`, `User=hackathon`,
`Restart=always`, `ProtectSystem=strict` with `ReadWritePaths=/data/ddc-knowledge`
as the only writable path. The data directory holds `knowledge.db` and
`read-tokens.json`; the latter stores sha256 digests only, is re-read per
request, and is managed by `read-token.py` (issue / list / revoke). A missing or
unreadable token file denies every request.
