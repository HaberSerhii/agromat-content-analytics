#!/usr/bin/env bash
# Install only the orders-sheet schedule; preserve all other application jobs.
set -euo pipefail
APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
ORDERS_SHEET_LOG="${ORDERS_SHEET_LOG:-/var/log/agromat-orders-sheet.log}"
chmod +x "$APP_DIR/scripts/run-orders-sheet-export.sh"
touch "$ORDERS_SHEET_LOG"
TEMP_CRON=$(mktemp)
trap 'rm -f "$TEMP_CRON"' EXIT
crontab -l 2>/dev/null | grep -v 'scripts/run-orders-sheet-export.sh' > "$TEMP_CRON" || true
# Half-hourly schedule is independent of cron's timezone/DST: the runner itself
# works only in the 07:00-08:10 Europe/Kyiv slots.
printf '0,30 * * * * APP_DIR=%s %s/scripts/run-orders-sheet-export.sh >> %s 2>&1\n' "$APP_DIR" "$APP_DIR" "$ORDERS_SHEET_LOG" >> "$TEMP_CRON"
crontab "$TEMP_CRON"
echo 'Orders sheet export installed: daily at 07:00, 07:30 and 08:00 Europe/Kyiv'
