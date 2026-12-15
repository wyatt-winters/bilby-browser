#!/bin/sh
# Bilby Browser launcher.
#   bilby-browser --mine          your own copy, on your screen (the app-menu icon): your sign-ins and extensions, no API
#   bilby-browser                 Muse's copy (where: the "where" setting, default "desk" = Muse's desk if it's on, else hidden)
#   bilby-browser --service       Muse's copy under systemd: like the above, and moves onto Muse's desk when it turns on
#   bilby-browser --show          start on your own screen
#   bilby-browser --headless      start on an invisible display (Xvfb)
#   bilby-browser vault add REF --site example.com     save a sign-in (asks for username and password)
#   bilby-browser vault list | vault remove REF
#   bilby-browser token           where the API token is
set -eu
APP=${BILBY_BROWSER_APP:-/opt/bilby-browser/bilby-browser}
CONF="${BILBY_BROWSER_CONFIG:-$HOME/.config/bilby-browser}"
DESK_XAUTH="$HOME/.local/share/saddleos/muse-desk/Xauthority"

vault() {
  command -v secret-tool >/dev/null || { echo "secret-tool is missing (sudo apt install libsecret-tools)"; exit 1; }
  case "${1:-list}" in
    add)
      ref="${2:-}"; site=""
      [ "${3:-}" = "--site" ] && site="${4:-}"
      [ -n "$ref" ] && [ -n "$site" ] || { echo "usage: bilby-browser vault add REF --site example.com"; exit 2; }
      printf 'Username for %s (blank for none): ' "$site"; read -r user
      if [ -n "$user" ]; then
        printf '%s' "$user" | secret-tool store --label="Bilby Browser: $ref (username)" service bilby-browser ref "$ref" part username site "$site"
      fi
      echo "Password (typed into your wallet; nothing is shown):"
      secret-tool store --label="Bilby Browser: $ref" service bilby-browser ref "$ref" part password site "$site"
      echo "Saved \"$ref\" for $site in your wallet. Muse can fill it there; it never sees it." ;;
    list)
      secret-tool search --all service bilby-browser part password 2>&1 | sed -n 's/^attribute\.\(ref\|site\) = /\1: /p' ;;
    remove)
      [ -n "${2:-}" ] || { echo "usage: bilby-browser vault remove REF"; exit 2; }
      secret-tool clear service bilby-browser ref "$2" && echo "Removed $2." ;;
    *) echo "bilby-browser vault add REF --site SITE | list | remove REF"; exit 2 ;;
  esac
}

case "${1:-}" in
  vault) shift; vault "$@"; exit $? ;;
  token) echo "$CONF/token"; exit 0 ;;
esac

where="desk"
if [ -f "$CONF/settings.json" ]; then
  w=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("where","desk"))' "$CONF/settings.json" 2>/dev/null || echo desk)
  where="$w"
fi
for a in "$@"; do
  case "$a" in --show) where=screen ;; --headless) where=hidden ;; --mine) where=mine ;; esac
done
service=0
for a in "$@"; do [ "$a" = --service ] && service=1; done
if [ $service = 1 ]; then          # (not an option the browser itself knows)
  n=$#; i=0
  for a in "$@"; do i=$((i + 1)); [ "$a" = --service ] || set -- "$@" "$a"; done
  shift "$n"
fi

hidden() { exec xvfb-run -a -s "-screen 0 1600x1000x24" "$APP" --headless --ozone-platform=x11 "$@"; }

# Is Muse's desk really running? A leftover /tmp/.X11-unix/X7 from a desk that was switched off doesn't count:
# only a display that answers does.
desk_alive() {
  [ -f "$DESK_XAUTH" ] && [ -S /tmp/.X11-unix/X7 ] || return 1
  python3 -c 'import socket,sys
s = socket.socket(socket.AF_UNIX); s.settimeout(1)
try: s.connect("/tmp/.X11-unix/X7")
except OSError: sys.exit(1)' 2>/dev/null
}

# systemd mode: a small supervisor picks the display, watches Muse's desk and hands exits to systemd.
SERVICE_PY=${BILBY_BROWSER_SERVICE_PY:-/usr/lib/bilby-browser/bilby-service.py}
if [ $service = 1 ] && [ "$where" != mine ]; then exec python3 "$SERVICE_PY" "$where" "$APP" "$DESK_XAUTH" "$@"; fi

case "$where" in
  mine)
    # X11 (XWayland) so extension pop-ups open right under their buttons; Wayland can't place them.
    if [ -z "${DISPLAY:-}" ]; then echo "Your Bilby Browser needs your desktop (no display found)."; exit 1; fi
    unset BILBY_BROWSER_HEADLESS
    exec "$APP" --ozone-platform=x11 "$@" ;;
  desk)
    if desk_alive; then
      unset WAYLAND_DISPLAY
      DISPLAY=:7 XAUTHORITY="$DESK_XAUTH" exec "$APP" --ozone-platform=x11 "$@"
    fi
    hidden "$@" ;;
  hidden) hidden "$@" ;;
  *)
    if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then hidden "$@"; fi
    exec "$APP" --ozone-platform-hint=auto "$@" ;;
esac
