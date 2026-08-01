#!/bin/bash
# Puts the built app in /Applications, where you can find it.
#
#   npm run pack && npm run install-app
#
# Only worth running after a build. It replaces whatever is already installed.

set -euo pipefail

cd "$(dirname "$0")/.."

case "$(uname -m)" in
  arm64) BUILT="dist/mac-arm64/MetaPeek.app" ;;
  *)     BUILT="dist/mac/MetaPeek.app" ;;
esac

if [ ! -d "$BUILT" ]; then
  echo "No build at $BUILT — run 'npm run pack' or 'npm run dist' first." >&2
  exit 1
fi

TARGET="/Applications/MetaPeek.app"
LSR="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

# A running copy cannot be replaced cleanly.
pkill -f "MetaPeek.app/Contents/MacOS/MetaPeek" 2>/dev/null || true
sleep 1

rm -rf "$TARGET"
ditto "$BUILT" "$TARGET"

# The build is unsigned. A copy made on this machine is not quarantined, but a
# copy that has been through a disk image or a download is, and Gatekeeper
# reports that as "damaged" rather than as unsigned.
xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true

# Register the installed copy, and take the build output back out of the
# database — otherwise "Open With" lists MetaPeek twice, once from dist/.
"$LSR" -f "$TARGET"
"$LSR" -u "$PWD/dist/mac-arm64/MetaPeek.app" 2>/dev/null || true
"$LSR" -u "$PWD/dist/mac/MetaPeek.app" 2>/dev/null || true

echo "Installed to $TARGET"
