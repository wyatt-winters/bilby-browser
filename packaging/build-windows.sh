#!/usr/bin/env bash
# Build packaging/dist/Bilby-Browser-<ver>-windows-x64.zip: unzip and run "Bilby Browser.exe" (Windows 10/11, 64-bit).
# $1 = Electron's win32-x64 zip (same version as node_modules/electron). Not code-signed: SmartScreen asks once.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VER=$(node -p "require('$ROOT/package.json').version")
EZIP=$1
W=$(mktemp -d /tmp/bbwin.XXXX); trap 'rm -rf "$W"' EXIT
D="$W/Bilby Browser"
mkdir -p "$D" && ( cd "$D" && unzip -q "$EZIP" )
mv "$D/electron.exe" "$D/Bilby Browser.exe"
rm -f "$D/resources/default_app.asar"
mkdir -p "$D/resources/app"
cp -a "$ROOT/package.json" "$ROOT/src" "$ROOT/lists" "$D/resources/app/"
( cd "$D/resources/app" && npm install --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null 2>&1 )
cat > "$D/README.txt" <<TXT
Bilby Browser $VER for Windows 10/11 (64-bit)

1. Unzip this folder somewhere permanent (for example C:\Users\<you>\Bilby Browser).
2. Double-click "Bilby Browser.exe". The first time, Windows SmartScreen may say it protected your PC
   (the app isn't signed by a publisher yet): click "More info", then "Run anyway".
3. Right-click "Bilby Browser.exe" > Show more options > Pin to taskbar (or Send to > Desktop) for a shortcut.
TXT
mkdir -p "$ROOT/packaging/dist"
OUT="$ROOT/packaging/dist/Bilby-Browser-$VER-windows-x64.zip"
rm -f "$OUT"; ( cd "$W" && zip -qr "$OUT" "Bilby Browser" )
ls -la "$OUT"
