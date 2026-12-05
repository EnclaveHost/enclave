#!/bin/sh
# linux/host/image/build.sh OUT_DIR KEY.pem CERT.pem - builds the host image with mkosi (20.x), as root.
# The Secure Boot key signs the unified kernel image; the machine's firmware must trust CERT. Prints the image digest
# the relay would list: the SHA-256 Authenticode hash of EFI/BOOT/BOOTX64.EFI, which is what firmware extends PCR 4 with.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=$1; KEY=$2; CERT=$3
mkdir -p "$OUT"
WORK=$(mktemp -d "$OUT/.build.XXXXXX"); trap 'rm -rf "$WORK"' EXIT
cp -a "$HERE/mkosi.conf" "$HERE/mkosi.repart" "$HERE/mkosi.postinst" "$WORK/"
mkdir -p "$WORK/mkosi.extra"; cp -a "$HERE/tree/." "$WORK/mkosi.extra/"
install -D -m 755 "$HERE/../tpm-evidence.sh" "$WORK/mkosi.extra/usr/lib/enclave/tpm-evidence.sh"
install -m 644 "$HERE/../linuxhost-evidence.mjs" "$HERE/../lab-agent.mjs" "$WORK/mkosi.extra/usr/lib/enclave/"
cd "$WORK"
SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-1764806400} ${MKOSI:-mkosi} --force --secure-boot-key "$KEY" --secure-boot-certificate "$CERT" \
  ${MKOSI_EXTRA_PATH:+--extra-search-path "$MKOSI_EXTRA_PATH"} --output-dir "$OUT" --cache-dir "$OUT/.cache" --workspace-dir "$OUT" build
echo "image digest (PCR 4 boot application): $(python3 -I "$HERE/image-digest.py" "$OUT/enclave-host.efi")"
