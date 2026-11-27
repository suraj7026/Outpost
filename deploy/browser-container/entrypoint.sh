#!/usr/bin/env bash
set -euo pipefail
umask 077

readonly runtime=/tmp/outpost-browser
readonly profile=/data/chrome-profile
readonly auth_file=/run/secrets/viewer-auth
readonly width="${SCREEN_WIDTH:-1280}" height="${SCREEN_HEIGHT:-720}"
readonly start_url="${START_URL:-https://www.google.com}"

fail() { printf '%s\n' "$*" >&2; exit 1; }

[[ $EUID == 10001 ]] || fail 'Browser must run as its dedicated unprivileged user.'
[[ $width =~ ^[0-9]{3,4}$ && $height =~ ^[0-9]{3,4}$ ]] &&
  (( 10#$width >= 320 && 10#$width <= 2560 && 10#$height >= 240 && 10#$height <= 1440 )) ||
  fail 'Screen dimensions must be within 320x240 and 2560x1440.'
[[ -s $auth_file && -r $auth_file ]] || fail 'Mount a viewer password file before starting.'
if LC_ALL=C grep -Eqv '^[a-zA-Z0-9_.-]+:\$2[aby]\$[0-9]{2}\$[./a-zA-Z0-9]{53}$' "$auth_file"; then
  fail 'The viewer password file must contain bcrypt htpasswd entries.'
fi
/usr/bin/python3 -I -B -S -c '
from urllib.parse import urlsplit
import sys
text = sys.argv[1]
try:
    url = urlsplit(text)
    valid = (text.startswith(("http://", "https://")) and url.hostname and
             url.username is None and url.password is None and
             not any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in text))
    url.port
except ValueError:
    valid = False
if not valid:
    sys.exit("START_URL must be an HTTP or HTTPS URL without embedded credentials.")
' "$start_url"

[[ -d $profile && -w $profile && -O $profile ]] || fail 'Chrome profile must be writable and owned by UID 10001.'
chmod 0700 "$profile"
exec 9>"$profile/.outpost-browser.lock"
flock -n 9 || fail 'Chrome profile is already in use.'
mkdir -m 0700 "$runtime"
export XAUTHORITY="$runtime/Xauthority"
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" MIT-MAGIC-COOKIE-1 "$(mcookie)"

pids=()
chrome_pid=''
cleanup() {
  local code=$?
  trap - EXIT
  trap '' TERM INT
  if [[ -n $chrome_pid ]] && kill -TERM "$chrome_pid" 2>/dev/null; then
    for ((i=0; i<80; i++)); do
      kill -0 "$chrome_pid" 2>/dev/null || break
      sleep 0.1
    done
  fi
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  for ((i=0; i<10; i++)); do
    local running=false
    for pid in "${pids[@]}"; do
      if kill -0 "$pid" 2>/dev/null; then running=true; fi
    done
    [[ $running == true ]] || break
    sleep 0.1
  done
  for pid in "${pids[@]}"; do kill -KILL "$pid" 2>/dev/null || true; done
  wait || true
  exit "$code"
}
trap cleanup EXIT
trap 'exit 0' TERM INT

Xtigervnc "$DISPLAY" -geometry "${width}x${height}" -depth 24 -auth "$XAUTHORITY" \
  -nolisten tcp -rfbport -1 -rfbunixpath "$runtime/vnc.sock" -rfbunixmode 0600 \
  -SecurityTypes None -AlwaysShared 9>&- &
x_pid=$!
pids+=("$x_pid")
for ((i=0; i<100; i++)); do
  kill -0 "$x_pid" 2>/dev/null || fail 'Virtual display stopped.'
  if [[ -S $runtime/vnc.sock ]] && xdpyinfo >/dev/null 2>&1; then break; fi
  sleep 0.1
done
[[ -S $runtime/vnc.sock ]] && xdpyinfo >/dev/null 2>&1 || fail 'Virtual display did not become ready.'

export DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/session-bus"
dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --nofork 9>&- &
pids+=("$!")
openbox 9>&- &
pids+=("$!")
google-chrome-stable --user-data-dir="$profile" \
  --window-position=0,0 --window-size="${width},${height}" --start-maximized \
  --no-first-run --no-default-browser-check -- "$start_url" 9>&- &
chrome_pid=$!
pids+=("$chrome_pid")
printf '%s\n' "$chrome_pid" > "$runtime/chrome.pid"

/usr/bin/python3 -I -B /usr/local/lib/outpost/vnc-bridge.py 9>&- &
pids+=("$!")
nginx -c /etc/nginx/outpost.conf -g 'daemon off;' 9>&- &
pids+=("$!")
wait -n "${pids[@]}" || true
fail 'An essential browser service stopped.'
