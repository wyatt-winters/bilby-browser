#!/usr/bin/env bash
# Build packaging/dist/bilby-browser-chromebook_<ver>_<arch>.deb for a Chromebook's Linux (Crostini, Debian).
# Just the browser (your own copy): no Muse desk service, no Chromium add-ons/policies.
# $1 = amd64 | arm64; $2 = Electron's linux zip for arm64 (amd64 uses node_modules/electron).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VER=$(node -p "require('$ROOT/package.json').version")
ARCH=${1:-amd64}; EZIP=${2:-}
W=$(mktemp -d /tmp/bbcros.XXXX); trap 'rm -rf "$W"' EXIT
P="$W/pkg"; O="$P/opt/bilby-browser"
mkdir -p "$O/resources/app" "$P/usr/bin" "$P/usr/share/applications" "$P/usr/share/icons/hicolor/256x256/apps" "$P/DEBIAN"
if [ "$ARCH" = amd64 ]; then cp -a "$ROOT/node_modules/electron/dist/." "$O/"; else ( cd "$O" && unzip -q "$EZIP" ); fi
mv "$O/electron" "$O/bilby-browser"
rm -f "$O/resources/default_app.asar"
cp -a "$ROOT/package.json" "$ROOT/src" "$ROOT/lists" "$O/resources/app/"
( cd "$O/resources/app" && npm install --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null 2>&1 )
cat > "$P/usr/bin/bilby-browser" <<'SH'
#!/bin/sh
# Bilby Browser on a Chromebook: your own copy (the --mine mode), shown on the Chromebook's screen.
exec /opt/bilby-browser/bilby-browser --mine "$@"
SH
chmod 0755 "$P/usr/bin/bilby-browser"
cat > "$P/usr/share/applications/bilby-browser.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Bilby Browser
Comment=Bilby Browser: The Tide, your docked apps, Muse
Exec=/usr/bin/bilby-browser %U
Icon=bilby-browser
Terminal=false
Categories=Network;WebBrowser;
MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;
StartupWMClass=Bilby Browser
DESK
install -m 0644 "$ROOT/src/assets/bilby-256.png" "$P/usr/share/icons/hicolor/256x256/apps/bilby-browser.png"
SIZE=$(du -sk "$P" | cut -f1)
cat > "$P/DEBIAN/control" <<CTL
Package: bilby-browser
Version: $VER
Architecture: $ARCH
Maintainer: Winters & Winters <wyatt@winters-company.com>
Installed-Size: $SIZE
Depends: libnss3, libgtk-3-0t64 | libgtk-3-0, libgbm1, libasound2t64 | libasound2, libxkbcommon0, libxss1
Section: web
Priority: optional
Description: Bilby Browser for Chromebooks (Linux on ChromeOS)
 The Tide tab rail, docked web apps (Muse, Messages, Slack and your own), Bilby Shields.
CTL
cat > "$P/DEBIAN/postinst" <<'PI'
#!/bin/sh
set -e
chown root:root /opt/bilby-browser/chrome-sandbox && chmod 4755 /opt/bilby-browser/chrome-sandbox || true
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true
exit 0
PI
chmod 0755 "$P/DEBIAN/postinst"
mkdir -p "$ROOT/packaging/dist"
OUT="$ROOT/packaging/dist/bilby-browser-chromebook_${VER}_${ARCH}.deb"
dpkg-deb --root-owner-group -Zxz -b "$P" "$OUT" >/dev/null
ls -la "$OUT"
