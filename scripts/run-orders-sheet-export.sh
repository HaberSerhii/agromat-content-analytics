#!/usr/bin/env bash
# Daily export of site orders and stock to the Google Sheet for search reports.
set -euo pipefail
APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$APP_DIR"
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi
# Cron fires every half hour in the server's own timezone; only the 07:00, 07:30
# and 08:00 Kyiv slots do work, so the sheet is ready by 08:30 all year round.
# Later slots repeat the same idempotent refresh and act as retries.
if [ "${1:-}" = "--now" ]; then
  shift
else
  KYIV_TIME=$((10#$(TZ=Europe/Kyiv date +%H%M)))
  if [ "$KYIV_TIME" -lt 700 ] || [ "$KYIV_TIME" -gt 810 ]; then exit 0; fi
fi
# flock releases on crashes/reboots, unlike a stale PID lock file.
exec 9>"${TMPDIR:-/tmp}/agromat-orders-sheet-export.lock"
flock -n 9 || exit 0
exec node "$APP_DIR/scripts/orders-sheet-export.mjs" "$@"
