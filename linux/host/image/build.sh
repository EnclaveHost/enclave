#!/bin/sh
# linux/host/image/build.sh OUT_DIR [KEY.pem CERT.pem] - builds the host image with mkosi (20.x), as root.
# The Secure Boot key signs the unified kernel image; the machine's firmware must trust CERT. Prints the image digest
# the relay would list: the SHA-256 Authenticode hash of EFI/BOOT/BOOTX64.EFI, which is what firmware extends PCR 4 with.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=$1; KEY=${2-}; CERT=${3-}
mkdir -p "$OUT"
WORK=$(mktemp -d "$OUT/.build.XXXXXX"); trap 'rm -rf "$WORK"' EXIT
cp -a "$HERE/mkosi.conf" "$HERE/mkosi.postinst" "$HERE/mkosi.finalize" "$WORK/"
mkdir -p "$WORK/mkosi.extra"; cp -a "$HERE/tree/." "$WORK/mkosi.extra/"
install -D -m 755 "$HERE/../tpm-evidence.sh" "$WORK/mkosi.extra/usr/lib/enclave/tpm-evidence.sh"
install -m 644 "$HERE/../linuxhost-evidence.mjs" "$HERE/../host-capacity.mjs" "$HERE/../lab-agent.mjs" "$WORK/mkosi.extra/usr/lib/enclave/"
install -m 644 "$HERE/../../../relay/linuxhost-report.mjs" "$WORK/mkosi.extra/usr/lib/enclave/"   # the host service signs with it
# the parts that need a bundler and a Go toolchain (prebuild.sh): the lease service, the operator's signer, the Enclave
# network agent and its WireGuard process. Made here, or taken from ENCLAVE_PREBUILT when the build machine has neither
# tool; either way the files are in the image and so in the digest a relay lists.
if [ -n "${ENCLAVE_PREBUILT-}" ]; then
  for f in leased.bundle.mjs operator-sign.mjs privacy-agent.mjs windows-circuit-worker.mjs ingress-thread.mjs flops-probe.wasm; do install -m 644 "$ENCLAVE_PREBUILT/$f" "$WORK/mkosi.extra/usr/lib/enclave/$f"; done
  install -m 755 "$ENCLAVE_PREBUILT/enclave-wg" "$WORK/mkosi.extra/usr/lib/enclave/enclave-wg"
  install -m 755 "$ENCLAVE_PREBUILT/vsockrelay" "$WORK/mkosi.extra/usr/lib/enclave/vsockrelay"
else
  sh "$HERE/prebuild.sh" "$WORK/mkosi.extra/usr/lib/enclave"
fi
# Node is the pinned official build (prebuild.sh), as /usr/bin/node: the distribution's package is not installed
mkdir -p "$WORK/mkosi.extra/usr/bin"
if [ -n "${ENCLAVE_PREBUILT-}" ]; then install -m 755 "$ENCLAVE_PREBUILT/node" "$WORK/mkosi.extra/usr/bin/node"
else mv "$WORK/mkosi.extra/usr/lib/enclave/node" "$WORK/mkosi.extra/usr/bin/node"; fi
# wasmtime, the pinned official build (prebuild.sh), as /usr/bin/wasmtime: the compute measurement runs under it
if [ -n "${ENCLAVE_PREBUILT-}" ]; then install -m 755 "$ENCLAVE_PREBUILT/wasmtime" "$WORK/mkosi.extra/usr/bin/wasmtime"
else mv "$WORK/mkosi.extra/usr/lib/enclave/wasmtime" "$WORK/mkosi.extra/usr/bin/wasmtime"; fi
# the tunnel agent's one dependency: the WebSocket client the rest of the platform uses, from this tree's own copy
mkdir -p "$WORK/mkosi.extra/usr/lib/enclave/node_modules"
cp -a "$HERE/../../../node_modules/ws" "$WORK/mkosi.extra/usr/lib/enclave/node_modules/ws"
# lab: the attach script and the verifier it judges with, laid out as in the source tree, for the self-test
L="$WORK/mkosi.extra/usr/lib/enclave/lab"; mkdir -p "$L/linux/host" "$L/relay/fixtures"
cp "$HERE/../lab-attach.mjs" "$HERE/../linuxhost-evidence.mjs" "$L/linux/host/"
for f in vbs-credential vbs-verify vbs-tcglog vbs-tcglog-core avf-verify vbs-tpm vbs-policy linuxhost-verify; do cp "$HERE/../../../relay/$f.mjs" "$L/relay/"; done
cp "$HERE/../../../relay/fixtures/tpm-roots.pem" "$L/relay/fixtures/"
# LAB ONLY (ENCLAVE_LAB_EK_ROOTS=FILE): a rehearsal image for a VM with a software TPM also trusts that TPM's own
# authority. It is another image with another digest; no relay lists it and the release build never sets this.
if [ -n "${ENCLAVE_LAB_EK_ROOTS-}" ]; then cat "$ENCLAVE_LAB_EK_ROOTS" >> "$L/relay/fixtures/tpm-roots.pem"; echo "${ENCLAVE_LAB_TPM_MAKERS:-00001014}" > "$L/relay/fixtures/lab-tpm-makers"; echo "LAB IMAGE: trusts the software TPM authority in $ENCLAVE_LAB_EK_ROOTS"; fi
cd "$WORK"
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-1764806400}
${MKOSI:-mkosi} --force ${MKOSI_EXTRA_PATH:+--extra-search-path "$MKOSI_EXTRA_PATH"} \
  --output-dir "$OUT" --cache-dir "$OUT/.cache" --workspace-dir "$OUT" build
# the file's own build time is the fixed date too, then the one signature
python3 -I - "$OUT/enclave-host.efi" <<'PY'
import os, struct, sys
with open(sys.argv[1], "r+b") as f:
    f.seek(0x3c); pe = struct.unpack("<I", f.read(4))[0]
    f.seek(pe + 8); f.write(struct.pack("<I", int(os.environ["SOURCE_DATE_EPOCH"])))
PY
if [ -n "$KEY" ]; then   # a signer the caller holds (a release key in a hardware token, through sbsign's engine)
  sbsign --key "$KEY" --cert "$CERT" --output "$OUT/enclave-host.efi.signed" "$OUT/enclave-host.efi" 2>/dev/null
  mv "$OUT/enclave-host.efi.signed" "$OUT/enclave-host.efi"
  sbverify --cert "$CERT" "$OUT/enclave-host.efi" >/dev/null
else                     # no key to keep: a single-use signer, its certificate left in OUT/signer.pem
  sh "$HERE/sign-once.sh" "$OUT/enclave-host.efi" "$OUT/signer.pem"
fi
# what a relay lists: the image's digest and, beside it, the digest of the kernel inside it (some firmware records the
# kernel as a second boot application when the image starts it)
objcopy -O binary --only-section=.linux "$OUT/enclave-host.efi" "$OUT/.kernel.pe"
echo "image digest (PCR 4 boot application): $(python3 -I "$HERE/image-digest.py" "$OUT/enclave-host.efi"):$(python3 -I "$HERE/image-digest.py" "$OUT/.kernel.pe")"
rm -f "$OUT/.kernel.pe"
