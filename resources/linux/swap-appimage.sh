#!/bin/sh
# swap-appimage.sh: replace the running AppImage with the one the app downloaded and verified, after
# the app has exited, then relaunch.
#
# Inputs arrive in the environment (the product name has an apostrophe, which arguments may not):
#   SWAP_DOWNLOADED  the verified .AppImage
#   SWAP_TARGET      the AppImage file to replace
#   SWAP_LOG         the handover log
#   SWAP_PID         the app's process id, to wait for
#   SWAP_SHA256      the digest the staged copy must match, checked just before it replaces the target
#
# Whatever happens, an executable AppImage is left at the target: the new one if the swap worked, the
# old one untouched otherwise.

target="$SWAP_TARGET"
downloaded="$SWAP_DOWNLOADED"
dir="$(dirname "$target")"
staged="$dir/.dlutf-staged.AppImage"

say() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$1" >> "$SWAP_LOG"; }

relaunch() {
  # The old instance's AppImage variables describe its own mount, which is about to be gone.
  unset APPIMAGE APPDIR ARGV0 OWD
  "$target" >/dev/null 2>&1 &
}

say "swap: starting for pid $SWAP_PID"

# Wait for the app to exit before touching its file, but not forever: two minutes, then give up.
waited=0
while kill -0 "$SWAP_PID" 2>/dev/null; do
  if [ "$waited" -ge 600 ]; then
    say "swap: the app did not exit, keeping the current version"
    exit 1
  fi
  sleep 0.2
  waited=$((waited + 1))
done
say "swap: app exited"

if [ ! -f "$downloaded" ]; then
  say "swap: could not find the downloaded file, keeping the current version"
  relaunch
  exit 1
fi

keep_current() {
  say "swap: $1, keeping the current version"
  rm -f "$staged"
  relaunch
  exit 1
}

# Copy beside the target first, so the final step is a rename on one filesystem and the old file is
# only ever replaced by a complete one. One chain: the rename happens only if the copy, the mode change
# and the checksum all succeeded. Any failure removes the staged file and keeps the old one.
rm -f "$staged"
cp "$downloaded" "$staged" || keep_current "could not copy the downloaded file beside the target"
chmod 755 "$staged" || keep_current "could not make the staged file executable"
[ -n "$SWAP_SHA256" ] || keep_current "no checksum was handed over"
actual="$(sha256sum "$staged" 2>/dev/null | cut -d' ' -f1)"
[ "$actual" = "$SWAP_SHA256" ] || keep_current "the staged file did not match its checksum"
mv -f "$staged" "$target" || keep_current "could not replace the file"

rm -f "$downloaded"
say "swap: swapped in the new version"
relaunch
exit 0
