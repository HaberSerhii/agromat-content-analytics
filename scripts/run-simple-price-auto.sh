#!/usr/bin/env bash

set -euo pipefail

APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
LOG_FILE="${SIMPLE_PRICE_LOG:-/var/log/agromat-simple-price.log}"
LOCK_DIR="${SIMPLE_PRICE_LOCK_DIR:-/tmp/agromat-simple-price.lock}"

cd "$APP_DIR"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

mkdir -p "$(dirname "$LOG_FILE")"
touch "$LOG_FILE"

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  printf '[%s] simple price refresh skipped: another run is active\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" >>"$LOG_FILE"
  exit 0
fi
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

# Keep a laptop awake for as long as this run lasts (no-op on Linux servers).
if command -v caffeinate >/dev/null 2>&1; then
  caffeinate -i -w $$ &
fi

run_adapter() {
  case "$1" in
    vannaja) node scripts/vannaja-worker.mjs --skip-if-published-today ;;
    *) node scripts/simple-price-worker.mjs --adapter "$1" --skip-if-published-today ;;
  esac
}

ts() { date '+%Y-%m-%dT%H:%M:%S%z'; }

# Order matters only for timing: each competitor runs on its own, and a
# failure is logged and skipped so the next one still starts. Failed ones get
# one more attempt after the whole round (e.g. after a short network outage).
ADAPTERS="${SIMPLE_PRICE_ADAPTERS:-leoceramika vannaja plitka}"

{
  printf '\n[%s] Starting competitor refresh: %s\n' "$(ts)" "$ADAPTERS"
  if [ -n "${WAIT_FOR_ADAPTER:-}" ]; then
    node scripts/lib/wait-for-competitor-snapshot.mjs --adapter "$WAIT_FOR_ADAPTER" \
      --until "${WAIT_UNTIL:-08:00}" || true
  fi

  FAILED_LIST=""
  for adapter in $ADAPTERS; do
    printf '[%s] %s: start\n' "$(ts)" "$adapter"
    if run_adapter "$adapter"; then
      printf '[%s] %s: ok\n' "$(ts)" "$adapter"
    else
      printf '[%s] %s: FAILED, moving on\n' "$(ts)" "$adapter"
      FAILED_LIST="$FAILED_LIST $adapter"
    fi
  done

  FAILED=0
  for adapter in $FAILED_LIST; do
    printf '[%s] %s: retry\n' "$(ts)" "$adapter"
    if run_adapter "$adapter"; then
      printf '[%s] %s: ok on retry\n' "$(ts)" "$adapter"
    else
      printf '[%s] %s: FAILED again\n' "$(ts)" "$adapter"
      FAILED=1
    fi
  done

  printf '[%s] Finished competitor refresh (status=%s)\n' "$(ts)" "$FAILED"
  exit "$FAILED"
} >>"$LOG_FILE" 2>&1
