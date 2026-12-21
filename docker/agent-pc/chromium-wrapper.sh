#!/bin/sh
set -eu

# Use RAM-backed /dev/shm when >= 256 MiB is available; fall back to /tmp only on small default shm.
SHM_KB="$(df -k /dev/shm 2>/dev/null | awk 'NR==2 {print $2}' || echo 0)"
SHM_FLAG=""
if [ "${SHM_KB:-0}" -lt 262144 ]; then
  SHM_FLAG="--disable-dev-shm-usage"
fi

BROWSER_LANG="${AGENT_PC_BROWSER_LANG:-ko-KR}"

# Invoke the real Chromium binary directly so Debian's /usr/bin/chromium wrapper
# does not inject --load-extension= (which agenticbrowser rejects as unsafe).
BIN="/usr/bin/chromium"
if [ -x /usr/lib/chromium/chromium ]; then
  BIN="/usr/lib/chromium/chromium"
fi

# shellcheck disable=SC2086
exec "${BIN}" \
  --no-sandbox \
  ${SHM_FLAG} \
  --disable-gpu \
  --disable-infobars \
  --password-store=basic \
  --lang="${BROWSER_LANG}" \
  "$@"
