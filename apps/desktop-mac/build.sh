#!/bin/bash
# Builds "dist/MYEV Media.app" with the Xcode Command Line Tools alone
# (no Xcode project, no package manager, no downloads).
#
#   ./build.sh            build for this Mac's architecture
#   ./build.sh universal  build for Apple silicon and Intel
#
# The result is ad-hoc signed: it runs on the Mac that built it. Giving it
# to other people needs a Developer ID signature and notarisation (README).
set -euo pipefail

cd "$(dirname "$0")"

APP_NAME="MYEV Media"
EXECUTABLE="MYEVMedia"
MIN_MACOS="13.0"
OUT="dist"
APP="$OUT/$APP_NAME.app"
ICON_SOURCE="../web/app/icon.png"

rm -rf "$APP" "$OUT/build"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$OUT/build"

compile() { # <arch> <output>
  swiftc -O -swift-version 5 \
    -target "$1-apple-macos$MIN_MACOS" \
    -framework Cocoa -framework WebKit \
    Sources/*.swift -o "$2"
}

if [ "${1:-}" = "universal" ]; then
  compile arm64 "$OUT/build/$EXECUTABLE-arm64"
  compile x86_64 "$OUT/build/$EXECUTABLE-x86_64"
  lipo -create "$OUT/build/$EXECUTABLE-arm64" "$OUT/build/$EXECUTABLE-x86_64" -output "$APP/Contents/MacOS/$EXECUTABLE"
else
  compile "$(uname -m)" "$APP/Contents/MacOS/$EXECUTABLE"
fi

cp Info.plist "$APP/Contents/Info.plist"

# App icon from the web app's own icon, so the two never drift apart.
ICONSET="$OUT/build/AppIcon.iconset"
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$ICON_SOURCE" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$ICON_SOURCE" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"

codesign --force --sign - "$APP"
rm -rf "$OUT/build"

echo "Built $APP"
