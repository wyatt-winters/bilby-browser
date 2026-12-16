#!/usr/bin/env bash
# Build packaging/dist/Bilby-Browser-<ver>-mac-arm64.zip: "Bilby Browser.app" for Apple Silicon Macs (M1/M2/M3…).
# Needs Electron's darwin-arm64 zip (same version as node_modules/electron), given as $1 or downloaded from
# Electron's GitHub releases. The app isn't Apple-signed: on the Mac it gets an ad-hoc signature with Apple's own
# `codesign` (see the README in the zip).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VER=$(node -p "require('$ROOT/package.json').version")
EVER=$(node -p "require('$ROOT/node_modules/electron/package.json').version")
EZIP=${1:-}
W=$(mktemp -d /tmp/bbmac.XXXX); trap 'rm -rf "$W"' EXIT
if [ -z "$EZIP" ]; then
  EZIP="$W/electron.zip"
  curl -fsSL -o "$EZIP" "https://github.com/electron/electron/releases/download/v$EVER/electron-v$EVER-darwin-arm64.zip"
fi
( cd "$W" && unzip -q "$EZIP" )                       # keeps the frameworks' symlinks
APP="$W/Bilby Browser.app"
mv "$W/Electron.app" "$APP"
R="$APP/Contents/Resources"
rm -f "$R/default_app.asar" "$R/electron.icns"
mkdir -p "$R/app"
cp -a "$ROOT/package.json" "$ROOT/src" "$ROOT/lists" "$R/app/"
( cd "$R/app" && npm install --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null 2>&1 )
python3 - "$ROOT" "$APP" "$VER" <<'PY'
import plistlib, sys
from PIL import Image
root, app, ver = sys.argv[1:4]
Image.open(f"{root}/packaging/branding/surfer-1024.png").convert("RGBA").save(f"{app}/Contents/Resources/bilby.icns",
    sizes=[(16, 16), (32, 32), (64, 64), (128, 128), (256, 256), (512, 512), (1024, 1024)])
p = f"{app}/Contents/Info.plist"
d = plistlib.load(open(p, "rb"))
d.update({
    "CFBundleName": "Bilby Browser", "CFBundleDisplayName": "Bilby Browser",
    "CFBundleIdentifier": "com.wintersandwinters.bilbybrowser", "CFBundleIconFile": "bilby.icns",
    "CFBundleShortVersionString": ver, "CFBundleVersion": ver,
    "NSCameraUsageDescription": "Websites you allow (like Google Meet) can use your camera.",
    "NSMicrophoneUsageDescription": "Websites you allow (like Google Meet) can use your microphone.",
    "NSHighResolutionCapable": True, "LSMinimumSystemVersion": "12.0",
})
d.pop("ElectronAsarIntegrity", None)
plistlib.dump(d, open(p, "wb"))
PY
cat > "$W/README.txt" <<EOF
Bilby Browser $VER for Apple Silicon Macs (M1/M2/M3/M4).

1. Drag "Bilby Browser.app" into Applications.
2. Open Terminal and run once (it isn't signed by an Apple developer account, so macOS needs this):
     xattr -cr "/Applications/Bilby Browser.app" && codesign --force --deep -s - "/Applications/Bilby Browser.app"
3. Open Bilby Browser from Applications or Launchpad.
EOF
mkdir -p "$ROOT/packaging/dist"
OUT="$ROOT/packaging/dist/Bilby-Browser-$VER-mac-arm64.zip"
rm -f "$OUT"
( cd "$W" && zip -qry "$OUT" "Bilby Browser.app" README.txt )
ls -la "$OUT"
