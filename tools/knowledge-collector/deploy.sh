#!/bin/sh
# Deploy the knowledge collector to the host that runs it.
#
#   ./deploy.sh user@host
#
# Backs up the service file and the database, installs the new code, restarts,
# and refuses to leave a service that does not come back up.
set -eu

HOST="${1:?usage: deploy.sh user@host}"
HERE=$(cd "$(dirname "$0")" && pwd)
STAMP=$(date +%Y%m%d-%H%M%S)
REMOTE=/opt/ddc-knowledge
DATA=/data/ddc-knowledge

echo "==> uploading ingest.py"
scp "$HERE/ingest.py" "$HOST:/tmp/ingest-new.py"

echo "==> backing up and installing"
ssh "$HOST" sh -s -- "$STAMP" <<'REMOTE_SCRIPT'
set -eu
STAMP="$1"
sudo cp /opt/ddc-knowledge/ingest.py "/opt/ddc-knowledge/ingest.py.bak-$STAMP"
# Checkpoint first: a copy taken with a live WAL is missing recent writes.
sudo python3 -c '
import sqlite3
c = sqlite3.connect("/data/ddc-knowledge/knowledge.db")
c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
c.close()
'
sudo cp /data/ddc-knowledge/knowledge.db "/data/ddc-knowledge/knowledge.db.bak-$STAMP"
sudo install -o root -g root -m 755 /tmp/ingest-new.py /opt/ddc-knowledge/ingest.py
sudo rm -rf /opt/ddc-knowledge/__pycache__
sudo systemctl restart ddc-knowledge-ingest
sleep 2
if ! sudo systemctl is-active --quiet ddc-knowledge-ingest; then
  echo "service did not come back: restoring the previous ingest.py" >&2
  sudo cp "/opt/ddc-knowledge/ingest.py.bak-$STAMP" /opt/ddc-knowledge/ingest.py
  sudo systemctl restart ddc-knowledge-ingest
  exit 1
fi
echo "service active, backup stamp $STAMP"
REMOTE_SCRIPT

echo "==> done. Fill the gap verdict for documents stored before it existed:"
echo "    ssh $HOST sudo -u hackathon DDC_KNOWLEDGE_DIR=$DATA python3 $REMOTE/ingest.py --backfill-gaps"
