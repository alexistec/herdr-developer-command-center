#!/bin/sh
# Devices (M3.4): installs AXe v2.2.0 — only that version — into a private folder for the Devices
# panel's optional "Live (AXe)" iOS mode. Not global, not Homebrew, nothing on PATH. Run by hand,
# once; the panel itself never downloads anything.
#   1. the official release asset, over HTTPS only, into a temporary folder
#   2. its SHA-256 must be the pinned one (= GitHub's digest for the asset)
#   3. the code signature must be valid, Developer ID, team BR6WD3M6ZD
#   4. copied into ~/Library/Application Support/herdr-devices/axe/v2.2.0 (0700)
# Nothing is unquarantined, re-signed or otherwise changed. Remove with:
#   rm -rf "$HOME/Library/Application Support/herdr-devices/axe"
set -eu
V=v2.2.0
SHA=456772eeec29cc3a4bcdf7f8fa46dfea39aa5e21350feea027e7e7c2f1c76922
TEAM=BR6WD3M6ZD
URL="https://github.com/cameroncooke/AXe/releases/download/$V/AXe-macOS-$V-universal.tar.gz"
DEST="$HOME/Library/Application Support/herdr-devices/axe/$V"
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/axe.tgz" "$URL"
echo "$SHA  $tmp/axe.tgz" | shasum -a 256 -c -
mkdir "$tmp/x"
tar -xzf "$tmp/axe.tgz" -C "$tmp/x"
for f in "$tmp/x/axe" "$tmp/x/Frameworks/FBControlCore.framework" "$tmp/x/Frameworks/FBSimulatorControl.framework"; do
  codesign --verify --strict --deep "$f"
  codesign -dvv "$f" 2>&1 | grep -qx "TeamIdentifier=$TEAM" || { echo "not signed by team $TEAM: $f" >&2; exit 1; }
done
"$tmp/x/axe" --version | grep -qx "$V" || { echo "unexpected version" >&2; exit 1; }
rm -rf "$DEST"
mkdir -p "$DEST"
chmod 700 "$HOME/Library/Application Support/herdr-devices" "$HOME/Library/Application Support/herdr-devices/axe" "$DEST"
cp -Rp "$tmp/x/." "$DEST/"
chmod -R go-rwx "$DEST"
echo "AXe $V installed in $DEST"
