#!/bin/sh
# linux/host/lab-app/build.sh OUT_DIR FRONT_BINARY [BUSYBOX] [CA_BUNDLE] - the smallest whole-VM app image (LAB): the
# platform's own front (isolation/vmboot/front, built static) in front of a one-page web server. It is an app image
# as isolation/vmboot defines one: root.img (squashfs), root.verity (its dm-verity tree, no superblock) and APP.json.
# build_boot.py wraps it for a platform. Needs mksquashfs and veritysetup; same inputs, same root hash.
set -eu
mkdir -p "$1"; OUT=$(readlink -f "$1"); FRONT=$2; BB=${3:-/usr/bin/busybox}; CA=${4:-/etc/ssl/certs/ca-certificates.crt}
mkdir -p "$OUT"; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
R=$T/root; mkdir -p "$R/bin" "$R/vm" "$R/www" "$R/etc/ssl/certs" "$R/proc" "$R/sys" "$R/dev" "$R/tmp" "$R/run" "$R/models"
cp "$BB" "$R/bin/busybox"; for a in sh ip httpd sleep cat echo mount; do ln -s busybox "$R/bin/$a"; done
cp "$FRONT" "$R/vm/front"; cp "$CA" "$R/etc/ssl/certs/ca.pem"
printf '<!doctype html><title>Enclave lab app</title><p>Served from inside a whole-VM guest on an Enclave Shield host on Linux.</p>\n' > "$R/www/index.html"
cat > "$R/vm/start" <<'S'
#!/bin/sh
# the app: a web page on the loopback, and the platform's front in front of it
export PATH=/bin
# the platform's init hands over a root with /dev only: the front reads the kernel command line and finds the host's
# report port through these two
mount -t proc proc /proc
mount -t sysfs sys /sys
ip link set lo up
ip link set eth0 up 2>/dev/null && ip addr add 10.0.2.15/24 dev eth0 && ip route add default via 10.0.2.2
echo "VMSTART: lab app"
httpd -p 127.0.0.1:8000 -h /www
exec /vm/front -report auto -local-name lab-app -ca-file /etc/ssl/certs/ca.pem
S
chmod 755 "$R/vm/start" "$R/vm/front" "$R/bin/busybox"
find "$R" -exec touch -h -d @1764806400 {} +
rm -f "$OUT/root.img" "$OUT/root.verity"
mksquashfs "$R" "$OUT/root.img" -all-root -noappend -no-xattrs -comp gzip -mkfs-time 1764806400 -all-time 1764806400 -quiet >/dev/null
SALT=$(printf 'enclave lab app' | sha256sum | cut -c1-64)
HASH=$(veritysetup format "$OUT/root.img" "$OUT/root.verity" --no-superblock --format 1 --hash sha256 --data-block-size 4096 --hash-block-size 4096 --salt "$SALT" | awk '/^Root hash:/ { print $3 }')
B=$(stat -c %s "$OUT/root.img"); [ $((B % 4096)) -eq 0 ]
cat > "$OUT/APP.json" <<J
{"schema": "enclave-vm-app/1", "rootHash": "$HASH", "rootBlocks": $((B / 4096)), "rootSalt": "$SALT",
 "artifacts": {"root.img": {"bytes": $B, "sha256": "$(sha256sum "$OUT/root.img" | cut -c1-64)"},
               "root.verity": {"bytes": $(stat -c %s "$OUT/root.verity"), "sha256": "$(sha256sum "$OUT/root.verity" | cut -c1-64)"}},
 "kernelModules": []}
J
echo "app root hash $HASH"
