#!/usr/bin/env bash
#
# Fast Direct Deploy for BTC Options Desk (Skips Test Suites).
#
# Usage:
#   ./deploy/deploy-fast.sh                 build and run locally without tests
#   ./deploy/deploy-fast.sh --host user@ip  build locally, ship, run there
#   ./deploy/deploy-fast.sh --no-prune      deploy, but keep every old image
#   ./deploy/deploy-fast.sh --no-backup     deploy without the database backup first
#   ./deploy/deploy-fast.sh --check         validate preflight only
#   ./deploy/deploy-fast.sh --help          show help
#
# Bypasses test database setup, unit/e2e tests, and development installs
# for an immediate, fast production build and restart. It still validates
# configuration and credentials, performs Docker multi-stage builds, and
# verifies post-deployment health checks with automatic rollback if unhealthy.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE="docker compose -f ${ROOT}/deploy/docker-compose.yml"
TAG="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || date -u +%Y%m%d%H%M)"

if [[ -n "$(git -C "$ROOT" status --porcelain 2>/dev/null)" ]]; then
  TAG="${TAG}-dirty-$(date -u +%H%M%S)"
fi

KEEP_IMAGES="${KEEP_IMAGES:-3}"
PRUNE=1
WEB_PORT="${WEB_PORT:-8099}"
WEB_BIND="${WEB_BIND:-172.17.0.1}"
DESK_HOST="$WEB_BIND"; [[ "$DESK_HOST" == "0.0.0.0" ]] && DESK_HOST=127.0.0.1
REMOTE=""
CHECK_ONLY=0
BACKUP=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK_ONLY=1; shift ;;
    --host)  REMOTE="${2:?--host needs user@host}"; shift 2 ;;
    --no-prune) PRUNE=0; shift ;;
    --no-backup) BACKUP=0; shift ;;
    --port)  WEB_PORT="${2:?--port needs port number}"; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

say()  { printf '\033[36m==>\033[0m %s\n' "$*"; }
fail() { printf '\033[31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }
# The api handed over without a gap where the running one holds the desk lock (deploy/handover.sh).
. "$ROOT/deploy/handover.sh"

tag_latest() {
  local want="$1" repo
  for repo in btc-desk-api btc-desk-web; do
    docker image inspect "${repo}:${want}" >/dev/null 2>&1 || continue
    docker tag "${repo}:${want}" "${repo}:latest"
  done
}

prune_images() {
  local repo tag keep removed=0
  for repo in btc-desk-api btc-desk-web; do
    keep="$(docker images "$repo" --format '{{.CreatedAt}}|{{.Tag}}' \
      | sort -r | cut -d'|' -f2 | grep -vx 'latest' | head -n "$KEEP_IMAGES" || true)"
    while IFS= read -r tag; do
      [[ -z "$tag" || "$tag" == "latest" || "$tag" == "$TAG" || "$tag" == "${PREV:-}" ]] && continue
      grep -qx -- "$tag" <<<"$keep" && continue
      if docker rmi "${repo}:${tag}" >/dev/null 2>&1; then removed=$((removed + 1)); fi
    done < <(docker images "$repo" --format '{{.Tag}}')
  done
  docker image prune -f >/dev/null 2>&1 || true
  docker builder prune -f --filter 'until=72h' >/dev/null 2>&1 || true
  say "removed ${removed} old image tags; kept ${TAG}, ${PREV:-no previous}, and the newest ${KEEP_IMAGES} of each"
}

# The same pruning, on the host a `--host` deploy shipped to: until 30 Sep 2026
# a remote deploy never pruned, and every release's images stayed there. There
# is no running-tag lookup over there, so it keeps the tag just started and the
# newest KEEP_IMAGES -- which include the one it replaced. `rmi` without -f
# still refuses an image a container uses.
prune_remote() {
  say "pruning old images on ${REMOTE}"
  ssh "$REMOTE" "KEEP=${KEEP_IMAGES} TAG=${TAG} bash -s" <<'SH' || say "pruning on ${REMOTE} failed; its images are as they were"
set -u
removed=0
for repo in btc-desk-api btc-desk-web; do
  keep="$(docker images "$repo" --format '{{.CreatedAt}}|{{.Tag}}' | sort -r | cut -d'|' -f2 | grep -vx latest | head -n "$KEEP" || true)"
  while IFS= read -r tag; do
    [[ -z "$tag" || "$tag" == latest || "$tag" == "$TAG" ]] && continue
    grep -qx -- "$tag" <<<"$keep" && continue
    if docker rmi "${repo}:${tag}" >/dev/null 2>&1; then removed=$((removed + 1)); fi
  done < <(docker images "$repo" --format '{{.Tag}}')
done
docker image prune -f >/dev/null 2>&1 || true
echo "removed ${removed} old image tags there; kept ${TAG} and the newest ${KEEP} of each"
SH
}

# ---------------------------------------------------------------- preflight
say "checking the build context for credentials"
for f in app-ket.txt .env app/server/.env deploy/.env; do
  [[ -e "$ROOT/$f" ]] && printf '    present (excluded from image): %s\n' "$f"
done
if git -C "$ROOT" ls-files --error-unmatch deploy/.env >/dev/null 2>&1; then
  fail "deploy/.env is tracked by git. Remove it from the index and change the database password."
fi
[[ -f "$ROOT/deploy/.env" ]] && grep -qE '^POSTGRES_PASSWORD=.+' "$ROOT/deploy/.env" \
  || fail "deploy/.env must set POSTGRES_PASSWORD (copy deploy/.env.example; openssl rand -base64 24)"
if git -C "$ROOT" ls-files --error-unmatch app-ket.txt >/dev/null 2>&1; then
  fail "app-ket.txt is tracked by git. Remove it from the index and rotate that key before deploying."
fi
if git -C "$ROOT" log --oneline --all -- app-ket.txt 2>/dev/null | grep -q .; then
  fail "app-ket.txt appears in git history. Rotate that key, then purge the history."
fi

say "checking tooling"
command -v docker >/dev/null || fail "docker is not installed"
command -v curl >/dev/null || fail "curl is not installed; the health check needs it"
docker compose version >/dev/null 2>&1 || fail "docker compose v2 is required"

if [[ $CHECK_ONLY -eq 1 ]]; then
  say "check only; preflight passed, nothing was built or started"
  exit 0
fi

# ---------------------------------------------------------------- build (fast)
say "skipping test suites: building images directly at tag ${TAG}"
TAG="$TAG" WEB_PORT="$WEB_PORT" WEB_BIND="$WEB_BIND" $COMPOSE build

# ---------------------------------------------------------------- ship
if [[ -n "$REMOTE" ]]; then
  say "shipping images to ${REMOTE}"
  docker save "btc-desk-api:${TAG}" "btc-desk-web:${TAG}" | gzip | \
    ssh "$REMOTE" 'gunzip | docker load'
  say "shipping compose files"
  ssh "$REMOTE" 'mkdir -p ~/btc-desk/deploy'
  scp "$ROOT/deploy/docker-compose.yml" "$REMOTE:~/btc-desk/deploy/"
  scp "$ROOT/deploy/.env" "$REMOTE:~/btc-desk/deploy/.env"
  ssh "$REMOTE" 'chmod 600 ~/btc-desk/deploy/.env'
  if [[ $BACKUP -eq 1 ]]; then
    scp "$ROOT/deploy/backup-db.sh" "$REMOTE:~/btc-desk/deploy/"
    say "backing up the database on ${REMOTE} first"
    ssh "$REMOTE" 'cd ~/btc-desk && if docker compose -f deploy/docker-compose.yml ps --status running -q db 2>/dev/null | grep -q .; then ./deploy/backup-db.sh; else echo "no database running yet: nothing to back up"; fi' \
      || fail "backup on ${REMOTE} failed; nothing was started"
  fi
  say "starting on ${REMOTE}"
  ssh "$REMOTE" "cd ~/btc-desk && TAG=${TAG} WEB_PORT=${WEB_PORT} WEB_BIND=${WEB_BIND} \
    docker compose -f deploy/docker-compose.yml up -d --no-build"
  tag_latest "$TAG"
  if [[ $PRUNE -eq 1 ]]; then prune_remote; fi
  say "deployed. Point your reverse proxy at port ${WEB_PORT} on that host."
  exit 0
fi

# ---------------------------------------------------------------- run locally
PREV=""
PREV_ID="$($COMPOSE ps -q api 2>/dev/null || true)"
if [[ -n "$PREV_ID" ]]; then
  PREV="$(docker inspect -f '{{.Config.Image}}' "$PREV_ID" 2>/dev/null | sed -n 's/^btc-desk-api://p' || true)"
fi
[[ "$PREV" == "$TAG" ]] && PREV=""
say "running now: ${PREV:-nothing}"

# A database backup before anything new starts: a deploy may carry migrations,
# and a migration cannot be taken back without one (restore with
# `deploy/backup-db.sh --restore FILE`). Skipped on a first deploy, when there
# is no database yet, and with --no-backup.
if [[ $BACKUP -eq 1 ]] && $COMPOSE ps --status running -q db 2>/dev/null | grep -q .; then
  say "backing up the database first"
  "$ROOT/deploy/backup-db.sh" || fail "backup failed; nothing was started"
fi

say "starting updated containers"
export TAG WEB_PORT WEB_BIND
# Stop-then-start left about seven seconds with no stop watched; the hand-over, a second or two (handover.sh).
handover_up || fail "the hand-over did not complete: the running desk was left as it was, or put back"

say "waiting for health"
for i in $(seq 1 30); do
  if curl -fsS "http://${DESK_HOST}:${WEB_PORT}/api/health" >/dev/null 2>&1; then
    say "healthy after ${i}s"
    # The detail (migrations, feeds) is only given from inside the container.
    $COMPOSE exec -T api node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>r.text()).then(console.log)" \
      || curl -fsS "http://${DESK_HOST}:${WEB_PORT}/api/health"
    echo
    say "front end: http://${DESK_HOST}:${WEB_PORT}/"
    tag_latest "$TAG"
    # The replay worker, as deploy.sh does it (23 Dec 2026: the fast deploy left it on the old build): restarted on the
    # new build only if it is running now, before the prune. It never trades; a run it was in is queued again.
    if [[ -n "$($COMPOSE --profile replay ps -q replay-worker 2>/dev/null)" ]]; then
      say "restarting the replay worker on ${TAG}"
      $COMPOSE --profile replay up -d --no-deps --no-build replay-worker \
        || printf '\033[33m==>\033[0m the replay worker did not restart; the desk is fine -- restart it by hand\n' >&2
    fi
    if [[ $PRUNE -eq 1 ]]; then prune_images; fi
    say "fast deployment complete!"
    exit 0
  fi
  sleep 1
done

printf '\033[31m==>\033[0m health check failed; last 40 log lines:\n' >&2
$COMPOSE logs --tail 40 >&2
if [[ -n "$PREV" ]]; then
  say "rolling back to ${PREV}"
  TAG="$PREV" WEB_PORT="$WEB_PORT" WEB_BIND="$WEB_BIND" $COMPOSE up -d api web
  tag_latest "$PREV"
fi
fail "deployment did not come up healthy"
