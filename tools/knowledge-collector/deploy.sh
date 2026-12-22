#!/bin/sh
# Deploy the knowledge collector to the host that runs it.
#
#   ./deploy.sh user@host [--backfill]
#
# Backs up ingest.py, knowledge.db and read-tokens.json, installs the new code
# (ingest.py, plus read-token.py when it exists next to this script), restarts
# the service, and checks health. SQLite's online backup includes committed
# writes still in the WAL. A backup failure stops before installation. If the
# restart or the health check fails, the previous code is restored and the
# service restarted; when the rollback's restart also fails it says so and
# reports where the backups are.
#
# This script deploys only the collector. It does not build, bump, publish or
# install the MCP client package; that is a separate release step.
#
# Options:
#   --backfill        run `ingest.py --backfill-gaps` and `--backfill-tiers` after a healthy start
#   PUBLIC_HEALTH_URL=https://.../knowledge-ingest/healthz
#                     also probe the public URL (through nginx) after the local check
#
# nginx: the write route needs `client_max_body_size 48m;` for
# /knowledge-ingest/ to match ingest.py MAX_REQUEST_BYTES (48 MiB). That is an
# nginx setting, not something this script edits.
set -eu

HOST="${1:?usage: deploy.sh user@host [--backfill]}"
BACKFILL=0
if [ "${2:-}" = "--backfill" ]; then
  BACKFILL=1
elif [ -n "${2:-}" ]; then
  echo "unknown argument: $2 (usage: deploy.sh user@host [--backfill])" >&2
  exit 2
fi
HERE=$(cd "$(dirname "$0")" && pwd)
STAMP=$(date +%Y%m%d-%H%M%S)
REMOTE=/opt/ddc-knowledge
DATA=/data/ddc-knowledge
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-}"
LOCAL_HEALTH_URL="http://127.0.0.1:4194/healthz"

HAS_READ_TOKEN=0
if [ -f "$HERE/read-token.py" ]; then
  HAS_READ_TOKEN=1
fi

echo "==> uploading ingest.py"
scp "$HERE/ingest.py" "$HOST:/tmp/ingest-new.py"
if [ "$HAS_READ_TOKEN" = "1" ]; then
  echo "==> uploading read-token.py"
  scp "$HERE/read-token.py" "$HOST:/tmp/read-token-new.py"
fi

echo "==> backing up and installing (stamp $STAMP)"
# OpenSSH joins the arguments into shell text. Quote even an empty fifth argument.
escaped_url=$(printf '%s\n' "$PUBLIC_HEALTH_URL" | sed "s/'/'\\\\''/g")
ssh "$HOST" sh -s -- "$STAMP" "$BACKFILL" "$HAS_READ_TOKEN" "$LOCAL_HEALTH_URL" "'$escaped_url'" <<'REMOTE_SCRIPT'
set -eu
STAMP="$1"
BACKFILL="$2"
HAS_READ_TOKEN="$3"
LOCAL_HEALTH_URL="$4"
PUBLIC_HEALTH_URL="$5"
REMOTE=/opt/ddc-knowledge
DATA=/data/ddc-knowledge

DONE=0
ROLLED_BACK=0
NEW_READ_TOKEN=0

rollback() {
  if [ "$ROLLED_BACK" = "1" ]; then return 0; fi
  ROLLED_BACK=1
  echo "!! deploy failed; restoring the previous collector code" >&2
  if [ -f "$REMOTE/ingest.py.bak-$STAMP" ]; then
    sudo cp "$REMOTE/ingest.py.bak-$STAMP" "$REMOTE/ingest.py" || true
  fi
  if [ -f "$REMOTE/read-token.py.bak-$STAMP" ]; then
    sudo cp "$REMOTE/read-token.py.bak-$STAMP" "$REMOTE/read-token.py" || true
  elif [ "$NEW_READ_TOKEN" = "1" ]; then
    sudo rm -f "$REMOTE/read-token.py" || true
  fi
  sudo rm -rf "$REMOTE/__pycache__" || true
  sudo systemctl restart ddc-knowledge-ingest || true
  sleep 2
  if sudo systemctl is-active --quiet ddc-knowledge-ingest; then
    echo "rollback complete: the previous collector is active" >&2
  else
    echo "rollback restart failed; manual intervention required" >&2
    echo "  code backup: $REMOTE/ingest.py.bak-$STAMP" >&2
    echo "  data backup: $DATA/knowledge.db.bak-$STAMP $DATA/read-tokens.json.bak-$STAMP" >&2
  fi
}

on_exit() {
  code=$?
  trap - EXIT
  if [ "$DONE" != "1" ]; then
    rollback
  fi
  exit "$code"
}

# -- backups first. A live reader may prevent even a full WAL checkpoint.
sudo python3 - "$DATA/knowledge.db" "$DATA/knowledge.db.bak-$STAMP" <<'BACKUP'
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory

source, target = map(Path, sys.argv[1:])
with TemporaryDirectory(dir=target.parent) as folder:
    snapshot = Path(folder) / "knowledge.db"
    uri = source.resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as live:
        with closing(sqlite3.connect(snapshot)) as backup:
            live.backup(backup)
    snapshot.chmod(0o600)
    # Publish only a complete snapshot, without replacing an existing backup.
    os.link(snapshot, target)
BACKUP
sudo cp "$REMOTE/ingest.py" "$REMOTE/ingest.py.bak-$STAMP"
if [ -f "$REMOTE/read-token.py" ]; then
  sudo cp "$REMOTE/read-token.py" "$REMOTE/read-token.py.bak-$STAMP"
fi
if [ -f "$DATA/read-tokens.json" ]; then
  sudo cp "$DATA/read-tokens.json" "$DATA/read-tokens.json.bak-$STAMP"
fi

# -- install the new code.
trap on_exit EXIT
sudo install -o root -g root -m 755 /tmp/ingest-new.py "$REMOTE/ingest.py"
if [ "$HAS_READ_TOKEN" = "1" ] && [ -f /tmp/read-token-new.py ]; then
  sudo install -o root -g root -m 755 /tmp/read-token-new.py "$REMOTE/read-token.py"
  NEW_READ_TOKEN=1
fi
sudo rm -rf "$REMOTE/__pycache__"

# -- restart and prove it is healthy; any failure before DONE=1 rolls back.
sudo systemctl restart ddc-knowledge-ingest
sleep 2
if ! sudo systemctl is-active --quiet ddc-knowledge-ingest; then
  echo "service did not come back after restart" >&2
  exit 1
fi

healthy=0
attempt=0
while [ "$attempt" -lt 15 ]; do
  if curl -fsS --max-time 2 "$LOCAL_HEALTH_URL" 2>/dev/null | grep -q '"ok"[[:space:]]*:[[:space:]]*true'; then
    healthy=1
    break
  fi
  attempt=$((attempt + 1))
  sleep 1
done
if [ "$healthy" != "1" ]; then
  echo "local health check failed: $LOCAL_HEALTH_URL" >&2
  exit 1
fi

if [ -n "$PUBLIC_HEALTH_URL" ]; then
  public_healthy=0
  attempt=0
  while [ "$attempt" -lt 10 ]; do
    if curl -fsS --max-time 3 -- "$PUBLIC_HEALTH_URL" 2>/dev/null | grep -q '"ok"[[:space:]]*:[[:space:]]*true'; then
      public_healthy=1
      break
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  if [ "$public_healthy" != "1" ]; then
    echo "public health check failed: $PUBLIC_HEALTH_URL" >&2
    exit 1
  fi
fi

DONE=1
echo "service active and healthy, backup stamp $STAMP"

# -- optional data fill; the new collector is already healthy, so a backfill
# failure does not roll the code back.
if [ "$BACKFILL" = "1" ]; then
  echo "==> backfilling the gap verdict for documents stored before it existed"
  if ! sudo -u hackathon DDC_KNOWLEDGE_DIR="$DATA" python3 "$REMOTE/ingest.py" --backfill-gaps; then
    echo "!! gap backfill failed; the new collector is healthy and left active" >&2
    exit 1
  fi
  echo "==> classifying tiers for structured documents stored before tier existed"
  if ! sudo -u hackathon DDC_KNOWLEDGE_DIR="$DATA" python3 "$REMOTE/ingest.py" --backfill-tiers; then
    echo "!! tier backfill failed; the new collector is healthy and left active" >&2
    exit 1
  fi
fi
REMOTE_SCRIPT

echo "==> done"
if [ "$BACKFILL" != "1" ]; then
  echo "    Fill the gap verdict for documents stored before it existed:"
  echo "    ssh $HOST sudo -u hackathon DDC_KNOWLEDGE_DIR=$DATA python3 $REMOTE/ingest.py --backfill-gaps"
echo "    ssh $HOST sudo -u hackathon DDC_KNOWLEDGE_DIR=$DATA python3 $REMOTE/ingest.py --backfill-tiers"
fi
echo "    Collector only: this script does not publish or install the MCP client package."
