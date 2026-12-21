#!/bin/sh
set -eu
# Invoke the real Chromium binary directly so Debian's /usr/bin/chromium wrapper
# does not inject --load-extension= (which agenticbrowser rejects as unsafe).
if [ -x /usr/lib/chromium/chromium ]; then
  exec /usr/lib/chromium/chromium \
    --no-sandbox \
    --disable-dev-shm-usage \
    --disable-gpu \
    --disable-infobars \
    "$@"
fi
exec /usr/bin/chromium \
  --no-sandbox \
  --disable-dev-shm-usage \
  --disable-gpu \
  --disable-infobars \
  "$@"
