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

# Your Bilby Browser on Chromium. Snap Chromium (Kubuntu's) can only read its own folder, so the profile and
# Bilby's two add-ons live under ~/snap/chromium/common; a regular Chromium uses ~/.config/bilby-browser-chromium.
exec_chromium() {
  # Kubuntu's Chromium is a snap. A snap can only write inside ~/snap/chromium, so when the Chromium snap is
  # installed, always start it through snap and keep the profile there, whatever "chromium" points at on PATH.
  if [ -z "${BILBY_CHROMIUM:-}" ] && [ -d "${BILBY_SNAP_DIR:-/snap/chromium}" ] && command -v snap >/dev/null 2>&1; then
    CH="snap"; CHARGS="run chromium"; BASE="$HOME/snap/chromium/common"
  else
    CH=""; CHARGS=""
    for c in "${BILBY_CHROMIUM:-}" chromium chromium-browser; do
      [ -n "$c" ] && command -v "$c" >/dev/null 2>&1 && { CH=$(command -v "$c"); break; }
    done
    if [ -z "$CH" ]; then
      msg="Bilby Browser needs Chromium: sudo snap install chromium"
      command -v notify-send >/dev/null && notify-send -i bilby-browser "Bilby Browser" "$msg"
      echo "$msg"; exit 1
    fi
    BASE="$HOME/.config"
    case "$(readlink -f "$CH")" in /snap/*|*/snap) BASE="$HOME/snap/chromium/common" ;; esac
    if [ "$BASE" = "$HOME/.config" ] && head -c 4096 "$CH" 2>/dev/null | grep -q "/snap/bin/chromium\|snap run chromium"; then
      BASE="$HOME/snap/chromium/common"
    fi
  fi
  PROFILE="$BASE/bilby-browser-chromium"
  ADDONS="$BASE/bilby-browser-addons"
  SRC=${BILBY_CHROMIUM_ADDONS:-/usr/share/bilby-browser/chromium}
  mkdir -p "$PROFILE" "$ADDONS"
  rm -rf "$ADDONS/theme"                  # (0.5.0 test build had a theme add-on; the theme is a policy now)
  for d in newtab bilby; do         # refresh the add-ons when the package updated them
    if ! diff -rq -x _metadata "$SRC/$d" "$ADDONS/$d" >/dev/null 2>&1; then rm -rf "$ADDONS/$d"; mkdir -p "$ADDONS/$d"; (cd "$SRC/$d" && tar --exclude=_metadata -cf - .) | (cd "$ADDONS/$d" && tar -xf -) || true; fi
  done
  # First start: bring over the bookmarks from the previous Bilby Browser.
  if [ ! -e "$PROFILE/Default/Bookmarks" ] && [ -f "$HOME/.local/share/bilby-browser/mine/bookmarks.json" ]; then
    mkdir -p "$PROFILE/Default"
    python3 - "$HOME/.local/share/bilby-browser/mine/bookmarks.json" "$PROFILE/Default/Bookmarks" <<'PY' || true
import json, sys, time
items = json.load(open(sys.argv[1])).get("items", [])
skip = ("mail.google.com", "calendar.google.com", "drive.google.com", "docs.google.com", "meet.google.com")  # in the Workspace folder already
now = str(int((time.time() + 11644473600) * 1e6))
kids = [{"type": "url", "name": b.get("title") or b["url"], "url": b["url"], "id": str(i + 10), "date_added": now}
        for i, b in enumerate(items) if b.get("url", "").startswith("http") and not any(h in b["url"] for h in skip)]
root = lambda name, i, ch: {"type": "folder", "name": name, "id": str(i), "children": ch, "date_added": now, "date_modified": now}
json.dump({"version": 1, "roots": {"bookmark_bar": root("Bookmarks bar", 1, kids), "other": root("Other bookmarks", 2, []),
           "synced": root("Mobile bookmarks", 3, [])}}, open(sys.argv[2], "w"))
PY
  fi
  args=""
  for a in "$@"; do
    case "$a" in --mine|--show|--headless|--service) ;; --private) args="$args --incognito" ;; esac
  done
  urls=""
  for a in "$@"; do case "$a" in -*) ;; *) urls="$urls $a" ;; esac; done
  # Muse bridge: lets the Bilby sidebar talk to Bilby OS (127.0.0.1 only; the Bilby OS token stays out of the browser).
  BRIDGE=${BILBY_MUSE_BRIDGE:-/usr/lib/bilby-browser/muse-bridge.py}
  if [ -f "$BRIDGE" ] && command -v setsid >/dev/null 2>&1; then
    setsid python3 "$BRIDGE" >/dev/null 2>&1 < /dev/null &
  fi
  export CHROME_DESKTOP=bilby-browser.desktop
  echo "bilby-browser: starting $CH $CHARGS, profile $PROFILE" >&2
  # shellcheck disable=SC2086
  exec "$CH" $CHARGS --user-data-dir="$PROFILE" --class=BilbyBrowser --name=BilbyBrowser \
    --load-extension="$ADDONS/newtab,$ADDONS/bilby" --disable-features=DisableLoadExtensionCommandLineSwitch \
    --no-default-browser-check --no-first-run $args $urls
}

# systemd mode: a small supervisor picks the display, watches Muse's desk and hands exits to systemd.
SERVICE_PY=${BILBY_BROWSER_SERVICE_PY:-/usr/lib/bilby-browser/bilby-service.py}
if [ $service = 1 ] && [ "$where" != mine ]; then exec python3 "$SERVICE_PY" "$where" "$APP" "$DESK_XAUTH" "$@"; fi

case "$where" in
  mine)
    # Your own Bilby Browser: The Tide (v1, our own shell). "--chromium" opens the plain-Chromium copy instead
    # (every Chrome extension, Claude's included), which keeps its own profile and add-ons.
    for a in "$@"; do [ "$a" = --chromium ] && exec_chromium "$@"; done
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
