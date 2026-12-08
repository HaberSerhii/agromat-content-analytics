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

# Mac mode: launchd fires this hourly. Skip quietly before the morning window,
# after a fully successful run today, and while a laptop sleeps with the lid
# closed (Power Nap dark wakes last seconds and drop the network mid-run).
NOT_BEFORE_HOUR="${NOT_BEFORE_HOUR:-0}"
DONE_MARKER="$(dirname "$LOG_FILE")/.competitor-refresh-$(date +%F).ok"
if [ "$(date +%H | sed 's/^0//')" -lt "$NOT_BEFORE_HOUR" ] 2>/dev/null; then exit 0; fi
if [ -f "$DONE_MARKER" ]; then exit 0; fi
if command -v ioreg >/dev/null 2>&1; then
  CLAMSHELL="$(ioreg -r -k AppleClamshellState -d 1 2>/dev/null || true)"
  if echo "$CLAMSHELL" | grep -q '"AppleClamshellState" = Yes' \
    && echo "$CLAMSHELL" | grep -q '"AppleClamshellCausesSleep" = Yes'; then
    exit 0
  fi
fi

# Laptop schedule (FINAL_ATTEMPT_HOUR set, e.g. 10): one morning run, then one
# last run in the FINAL_ATTEMPT_HOUR hour if the morning one did not finish
# everything (or the laptop was off). After that nothing is collected today:
# the user gets a notification and decides what to do.
FINAL_ATTEMPT_HOUR="${FINAL_ATTEMPT_HOUR:-}"
STATE_DIR="$(dirname "$LOG_FILE")"
TODAY="$(date +%F)"
HOUR="${SIMPLE_PRICE_TEST_HOUR:-$(date +%H | sed 's/^0//')}"
FAILED_FILE="$STATE_DIR/.competitor-failed-$TODAY"
ATTEMPT_KIND=""

# Tell the user once a day which competitors were not updated after all attempts.
notify_not_updated() {
  local marker="$STATE_DIR/.competitor-notified-$TODAY" names text
  [ -f "$marker" ] && return 0
  if [ -s "$FAILED_FILE" ]; then
    names="$(tr '\n' ' ' <"$FAILED_FILE" | sed 's/ *$//; s/ /, /g')"
    text="Не оновились сьогодні після всіх спроб: $names. Нових спроб сьогодні не буде."
  else
    names="$(echo "${SIMPLE_PRICE_ADAPTERS:-leoceramika vannaja plitka}" | sed 's/ /, /g')"
    text="Збір сьогодні не запускався (ноутбук був вимкнений до кінця вікна ${FINAL_ATTEMPT_HOUR}:00): $names. Нових спроб сьогодні не буде."
  fi
  printf '[%s] NOT UPDATED TODAY: %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$text" >>"$LOG_FILE"
  if [ -n "${NOTIFY_COMMAND:-}" ]; then
    NOTIFY_TEXT="$text" bash -c "$NOTIFY_COMMAND" >>"$LOG_FILE" 2>&1 || true
  elif command -v osascript >/dev/null 2>&1; then
    NOTIFY_TEXT="$text" osascript -e 'display notification (system attribute "NOTIFY_TEXT") with title "AGROMAT: конкуренти не оновились" sound name "Basso"' >>"$LOG_FILE" 2>&1 || true
  fi
  rm -f "$STATE_DIR"/.competitor-notified-*
  touch "$marker"
}

if [ -n "$FINAL_ATTEMPT_HOUR" ]; then
  if [ -d "$LOCK_DIR" ]; then
    : # a run is still going; the lock check below logs it
  elif [ "$HOUR" -gt "$FINAL_ATTEMPT_HOUR" ]; then
    notify_not_updated
    exit 0
  elif [ "$HOUR" -eq "$FINAL_ATTEMPT_HOUR" ]; then
    if [ -f "$STATE_DIR/.competitor-attempt-final-$TODAY" ]; then
      notify_not_updated
      exit 0
    fi
    ATTEMPT_KIND=final
  else
    if [ -f "$STATE_DIR/.competitor-attempt-morning-$TODAY" ]; then exit 0; fi
    ATTEMPT_KIND=morning
  fi
fi

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  printf '[%s] simple price refresh skipped: another run is active\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" >>"$LOG_FILE"
  exit 0
fi
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

if [ -n "$ATTEMPT_KIND" ]; then
  rm -f "$STATE_DIR"/.competitor-attempt-"$ATTEMPT_KIND"-* "$STATE_DIR"/.competitor-failed-*
  touch "$STATE_DIR/.competitor-attempt-$ATTEMPT_KIND-$TODAY"
fi

# Keep a laptop awake for as long as this run lasts (no-op on Linux servers).
if command -v caffeinate >/dev/null 2>&1; then
  caffeinate -i -w $$ &
fi

# Sites that block the server IP but not a laptop run through the old parser's
# own adapter (Agromat_Parcer checkout next to this repo, with its .venv/.env).
PARCER_DIR="${PARCER_DIR:-$APP_DIR/../Agromat_Parcer}"

run_adapter() {
  case "$1" in
    vannaja) node scripts/vannaja-worker.mjs --skip-if-published-today ;;
    imperiia) (cd "$PARCER_DIR" && .venv/bin/python -m scripts.refresh_local_competitor imperiia --skip-if-published-today) ;;
    *) node scripts/simple-price-worker.mjs --adapter "$1" --skip-if-published-today ;;
  esac
}

ts() { date '+%Y-%m-%dT%H:%M:%S%z'; }

# Order matters only for timing: each competitor runs on its own, and a
# failure is logged and skipped so the next one still starts. Failed ones get
# one more attempt after the whole round (e.g. after a short network outage).
ADAPTERS="${SIMPLE_PRICE_ADAPTERS:-leoceramika vannaja plitka}"

# Sites that block an IP for too many requests get a single attempt a day: a
# failed pass is not retried after the round or by the next hourly launch, and
# it does not keep the queue running (Imperiia's Cloudflare blocked the laptop
# on 2026-12-05 and the hourly retries sent ~5000 requests into the block).
ONCE_A_DAY_ADAPTERS="${ONCE_A_DAY_ADAPTERS:-imperiia}"
once_a_day() { case " $ONCE_A_DAY_ADAPTERS " in *" $1 "*) return 0 ;; esac; return 1; }
attempt_marker() { echo "$(dirname "$LOG_FILE")/.attempted-$1-$(date +%F)"; }

{
  printf '\n[%s] Starting competitor refresh: %s\n' "$(ts)" "$ADAPTERS"
  if [ -n "${WAIT_FOR_ADAPTER:-}" ]; then
    node scripts/lib/wait-for-competitor-snapshot.mjs --adapter "$WAIT_FOR_ADAPTER" \
      --until "${WAIT_UNTIL:-08:00}" || true
  fi

  FAILED_LIST=""
  for adapter in $ADAPTERS; do
    if once_a_day "$adapter"; then
      if [ -f "$(attempt_marker "$adapter")" ]; then
        printf '[%s] %s: already tried today, next attempt tomorrow\n' "$(ts)" "$adapter"
        continue
      fi
      rm -f "$(dirname "$LOG_FILE")"/.attempted-"$adapter"-*
      touch "$(attempt_marker "$adapter")"
      printf '[%s] %s: start (single attempt today)\n' "$(ts)" "$adapter"
      if run_adapter "$adapter"; then
        printf '[%s] %s: ok\n' "$(ts)" "$adapter"
      else
        printf '[%s] %s: FAILED, no more attempts today\n' "$(ts)" "$adapter"
      fi
      continue
    fi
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
      echo "$adapter" >>"$FAILED_FILE"
    fi
  done

  printf '[%s] Finished competitor refresh (status=%s)\n' "$(ts)" "$FAILED"
  if [ "$FAILED" -eq 0 ]; then
    rm -f "$(dirname "$LOG_FILE")"/.competitor-refresh-*.ok
    touch "$DONE_MARKER"
  elif [ "$ATTEMPT_KIND" = final ]; then
    notify_not_updated
  fi
  exit "$FAILED"
} >>"$LOG_FILE" 2>&1
