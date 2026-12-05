#!/bin/sh
# linux/host/lab-guest/build.sh OUT_INITRD [BUSYBOX] - the test guest's initrd: a static busybox and init.
# Built the same way every time (fixed dates, sorted names), so its hash is the same wherever it is built from the
# same busybox.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd); OUT=$(readlink -f "$1"); BB=${2:-/usr/bin/busybox}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"; cp "$BB" "$T/bin/busybox"; cp "$HERE/init" "$T/init"; chmod 755 "$T/init" "$T/bin/busybox"
find "$T" -exec touch -h -d @1764806400 {} +
( cd "$T" && find . | LC_ALL=C sort | cpio -o -H newc --owner 0:0 --reproducible 2>/dev/null | gzip -n -9 > "$OUT" )
echo "initrd sha256 $(sha256sum "$OUT" | cut -c1-64)"
