#!/bin/sh
# Builds the macOS faculty app on a Mac: Nexora Smart Cast.app and a .dmg to hand out.
#
#   ./build-mac.sh                 unsigned, ad-hoc signature (works, faculty approve it once)
#   IDENTITY="Developer ID Application: Your Name (TEAMID)" ./build-mac.sh
#                                  real signature + notarization (needs an Apple Developer account)
#
# Needs only the Xcode command line tools (xcode-select --install): swiftc, codesign, hdiutil.
# No npm package, no Electron, no bundled browser - the .app is a few hundred KB and uses Safari or
# Chrome that the laptop already has.
#
# THIS SCRIPT CANNOT PRODUCE A MAC APP FROM WINDOWS. macOS will not let Swift for Mac be compiled or
# .app bundles be signed and notarized anywhere else, so run this on any Mac (a lab iMac is enough).

set -e

ROOT=$(cd "$(dirname "$0")" && pwd)

# The campus server offers whatever is in desktop/installs as a download on the Faculty Portal page
# (Class reminders -> Nexora desktop app), so Mac faculty can fetch the .dmg themselves.
publish() {
  mkdir -p "$ROOT/../installs"
  cp "$OUT/NexoraSmartCast.dmg" "$ROOT/../installs/NexoraSmartCast.dmg"
  echo "Published for download: desktop/installs/NexoraSmartCast.dmg"
}
OUT="$ROOT/dist"
APP="$OUT/Nexora Smart Cast.app"
NAME="Nexora Smart Cast"

rm -rf "$OUT"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$ROOT/Info.plist" "$APP/Contents/Info.plist"

echo "Compiling main.swift"
# -target keeps the binary usable on older faculty laptops; both Intel and Apple Silicon Macs run it
# because the build host produces its own native code (pass ARCH=arm64 or ARCH=x86_64 to force one).
ARCH=${ARCH:-$(uname -m)}
swiftc -O \
  -target "${ARCH}-apple-macos11.0" \
  -framework AppKit -framework Network -framework ServiceManagement \
  -o "$APP/Contents/MacOS/NexoraSmartCast" \
  "$ROOT/main.swift"

# The campus address and name go INSIDE the .app, so the first run on a faculty laptop already knows
# the server and nobody has to type it. Edit it before building, or point SETTINGS at your own file:
#   SETTINGS=~/dypiu.json ./build-mac.sh
if [ -z "$SETTINGS" ]; then
  SETTINGS="$ROOT/../win/settings.sample.json"
  echo "  note: using the sample campus settings in $SETTINGS - edit them, or pass SETTINGS=..."
fi
cp "$SETTINGS" "$APP/Contents/Resources/settings.json"

if [ -n "$IDENTITY" ]; then
  echo "Signing as: $IDENTITY"
  codesign --force --options runtime --timestamp --sign "$IDENTITY" \
    --entitlements "$ROOT/Nexora.entitlements" "$APP"
  if [ -n "$APPLE_ID" ]; then
    echo "Building the disk image first so it can be notarized as one item"
    hdiutil create -volname "$NAME" -srcfolder "$APP" -ov -format UDZO \
      "$OUT/NexoraSmartCast.dmg" >/dev/null
    codesign --force --sign "$IDENTITY" --timestamp "$OUT/NexoraSmartCast.dmg"
    xcrun notarytool submit "$OUT/NexoraSmartCast.dmg" \
      --apple-id "$APPLE_ID" --team-id "$TEAM_ID" --password "@keychain:AC_PASSWORD" --wait
    xcrun stapler staple "$OUT/NexoraSmartCast.dmg"
    xcrun stapler staple "$APP"
    publish
    echo "Notarized and stapled: faculty can open it with no warning at all."
    echo; ls -lh "$OUT"; exit 0
  fi
else
  echo "No IDENTITY set: ad-hoc signature. Faculty right-click the app and choose Open once."
  codesign --force --deep --sign - "$APP" || echo "  (codesign skipped)"
fi

hdiutil create -volname "$NAME" -srcfolder "$APP" -ov -format UDZO "$OUT/NexoraSmartCast.dmg" >/dev/null
publish

echo
echo "Built:"
ls -lh "$OUT" | tail -n +2
echo
echo "On this Mac, check it:"
echo "  \"/Applications/Nexora Smart Cast.app/Contents/MacOS/NexoraSmartCast\" --selftest"
echo "Give it to a faculty Mac: copy NexoraSmartCast.dmg, open it, drag the app to Applications, then"
echo "  open -a \"Nexora Smart Cast\""
