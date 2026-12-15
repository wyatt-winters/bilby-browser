#!/usr/bin/env bash
# Build packaging/dist/bilby-browser_<ver>_amd64.deb: Electron (Chromium) + the app + a filter-list snapshot.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VER=$(node -p "require('$ROOT/package.json').version")
EVER=$(node -p "require('$ROOT/node_modules/electron/package.json').version")
W=$(mktemp -d /tmp/bbdeb.XXXX); trap 'rm -rf "$W"' EXIT
P="$W/pkg"; O="$P/opt/bilby-browser"
mkdir -p "$O/resources/app" "$P/usr/bin" "$P/usr/lib/systemd/user" "$P/usr/share/applications" "$P/usr/share/icons/hicolor/256x256/apps" "$P/usr/share/icons/hicolor/512x512/apps" "$P/usr/share/icons/hicolor/48x48/apps" "$P/usr/share/doc/bilby-browser" "$P/DEBIAN"
cp -a "$ROOT/node_modules/electron/dist/." "$O/"
mv "$O/electron" "$O/bilby-browser"
rm -f "$O/resources/default_app.asar"
cp -a "$ROOT/package.json" "$ROOT/src" "$ROOT/lists" "$ROOT/test" "$O/resources/app/"
( cd "$O/resources/app" && npm install --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null 2>&1 )
install -m 0755 "$ROOT/packaging/bilby-browser.sh" "$P/usr/bin/bilby-browser"
install -D -m 0755 "$ROOT/packaging/bilby-service.py" "$P/usr/lib/bilby-browser/bilby-service.py"
mkdir -p "$P/usr/share/bilby-browser"
cp -r "$ROOT/packaging/chromium" "$P/usr/share/bilby-browser/chromium"
rm -rf "$P/usr/share/bilby-browser/chromium/policies" "$P"/usr/share/bilby-browser/chromium/*/_metadata
chmod -R u+rwX,go+rX "$P/usr/share/bilby-browser/chromium"
for d in /etc/chromium-browser/policies /etc/chromium/policies; do      # snap Chromium / Debian-style Chromium
  install -D -m 0644 "$ROOT/packaging/chromium/policies/managed/bilby-browser.json" "$P$d/managed/bilby-browser.json"
  install -D -m 0644 "$ROOT/packaging/chromium/policies/recommended/bilby-browser.json" "$P$d/recommended/bilby-browser.json"
done
install -D -m 0755 "$ROOT/packaging/muse-bridge.py" "$P/usr/lib/bilby-browser/muse-bridge.py"
install -m 0644 "$ROOT/packaging/bilby-browser.service" "$P/usr/lib/systemd/user/"
install -m 0644 "$ROOT/packaging/bilby-browser.desktop" "$P/usr/share/applications/"
install -m 0644 "$ROOT/src/assets/bilby-256.png" "$P/usr/share/icons/hicolor/256x256/apps/bilby-browser.png"
install -m 0644 "$ROOT/src/assets/bilby-512.png" "$P/usr/share/icons/hicolor/512x512/apps/bilby-browser.png"
install -m 0644 "$ROOT/src/assets/bilby-48.png" "$P/usr/share/icons/hicolor/48x48/apps/bilby-browser.png"
for s in 32 64 128; do install -D -m 0644 "$ROOT/packaging/branding/bilby-$s.png" "$P/usr/share/icons/hicolor/${s}x${s}/apps/bilby-browser.png"; done
cp "$ROOT/README.md" "$ROOT/docs/ARCHITECTURE.md" "$ROOT/docs/API.md" "$P/usr/share/doc/bilby-browser/"
cat > "$P/DEBIAN/control" <<CTL
Package: bilby-browser
Version: $VER
Architecture: amd64
Maintainer: Wyatt Winters <wyatt@saddleupai.com>
Recommends: chromium-browser | chromium
Depends: libnss3, libgtk-3-0t64 | libgtk-3-0, libgbm1, libasound2t64 | libasound2, libxkbcommon0, libsecret-tools, python3, xvfb, xauth
Section: web
Priority: optional
Description: Bilby Browser: an agent-first Chromium browser for Muse
 Chromium (Electron $EVER) with a local control API for Muse, native ad and tracker blocking (EasyList,
 EasyPrivacy, uBlock lists), and a window Wyatt can watch and take over. Wyatt's own copy (from the
 app menu) runs on his screen with Chrome Web Store extensions. No telemetry.
CTL
cat > "$P/DEBIAN/postinst" <<'PI'
#!/bin/sh
set -e
if [ "$1" = configure ]; then
    chown root:root /opt/bilby-browser/chrome-sandbox
    chmod 4755 /opt/bilby-browser/chrome-sandbox     # Chromium's sandbox helper (keeps the sandbox on)
    command -v update-desktop-database >/dev/null && update-desktop-database -q /usr/share/applications || true
    # Your Bilby Browser runs on Chromium: install it if it isn't there (Kubuntu ships Chromium as a snap).
    if ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1 && [ ! -x /snap/bin/chromium ]; then
        if command -v snap >/dev/null 2>&1; then
            echo "Bilby Browser: installing Chromium (snap)…"; snap install chromium || echo "Bilby Browser: run 'sudo snap install chromium'"
        else
            echo "Bilby Browser: install Chromium (sudo apt install chromium)"
        fi
    fi
    touch /usr/share/icons/hicolor
    command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -f /usr/share/icons/hicolor || true
fi
exit 0
PI
chmod 0755 "$P/DEBIAN/postinst"
mkdir -p "$ROOT/packaging/dist"
dpkg-deb --root-owner-group -Zxz -z6 --build "$P" "$ROOT/packaging/dist/bilby-browser_${VER}_amd64.deb" >/dev/null
ls -la "$ROOT/packaging/dist/bilby-browser_${VER}_amd64.deb"
