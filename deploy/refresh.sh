#!/usr/bin/env bash
# Harvest yesterday and today into chain.db, then hand the running desk a
# consistent copy. Safe to run repeatedly: the harvester skips days it already
# has, and the copy is a SQLite backup rather than a file grab, so it never
# ships a half-written WAL.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

TODAY="$(date -u +%F)"
YESTERDAY="$(date -u -d yesterday +%F)"

# The file this script ships. Named, not left to the harvester's default: until
# 30 Sep 2026 that default was harvester/chain.db, and 22 days went there.
export CHAIN_DB="$ROOT/chain.db"
# Today is skipped until its 12:00 UTC settlement has passed; run before that,
# this picks up yesterday.
python3 harvester/harvest_chain.py "$YESTERDAY" "$TODAY"

SNAP="$(mktemp -t chain-XXXXXX.db)"
trap 'rm -f "$SNAP"' EXIT
python3 - "$SNAP" <<'PY'
import sqlite3, sys
src = sqlite3.connect('chain.db')
dst = sqlite3.connect(sys.argv[1])
with dst:
    src.backup(dst)
# One plain file, with no write-ahead log beside it to be shipped or left behind.
dst.execute('PRAGMA journal_mode=DELETE')
print(dst.execute('SELECT COUNT(*) FROM days').fetchone()[0], 'days')
PY

# The running API, found by compose's own labels: its name ends in a number that goes up with every deploy
# (btc-desk-api-169), and until 19 Dec 2026 this asked for `btc-desk-api-1` -- so from 18 Nov each day's data reached
# the disk and never the desk. Two for a moment while a deploy hands over; they share the data volume, and each reloads.
PROJECT="${DESK_PROJECT:-btc-desk}"
mapfile -t APIS < <(docker ps --format '{{.Names}}' --filter "label=com.docker.compose.project=$PROJECT" --filter 'label=com.docker.compose.service=api')
if [[ ${#APIS[@]} -eq 0 ]]; then
    echo "no API of $PROJECT is running; database updated on disk only" >&2
    exit 1
fi

# Written beside the live file as the container's own user, checked, then renamed over it: whoever opens it reads the
# old file or the new one, whole, never half of either.
docker exec -i "${APIS[0]}" sh -c 'cat > /srv/data/chain.db.new' < "$SNAP"
SENT="$(stat -c %s "$SNAP")"
GOT="$(docker exec "${APIS[0]}" stat -c %s /srv/data/chain.db.new)"
if [[ "$SENT" != "$GOT" ]]; then
    docker exec "${APIS[0]}" rm -f /srv/data/chain.db.new
    echo "only $GOT of $SENT bytes arrived; the desk keeps the data it had" >&2
    exit 1
fi
docker exec "${APIS[0]}" sh -c 'cd /srv/data && mv -f chain.db.new chain.db && rm -f chain.db-wal chain.db-shm'

for API in "${APIS[@]}"; do
    # From inside the container: /api/reload answers only a signed-in session or
    # the container itself, and this script has no session (it got 401 from
    # 11 Sep to 30 Sep 2026, and the desk kept the old dataset).
    echo -n "$API: "
    docker exec "$API" node -e \
      "fetch('http://127.0.0.1:8787/api/reload',{method:'POST'}).then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)})"
done
