#!/bin/sh
# LAB: the host image judges its own boot once, with no network, and leaves the record on the partition it was
# started from, in EFI/enclave/lab (which must already exist: without it this does nothing). That folder is not
# measured and nothing read from it is trusted: a nonce the tester drew before the boot, the digests to list, the
# endorsement certificate fetched earlier (the TPM proves it is its own), and for a software TPM a lab root.
# The record (frame.json) is judged again elsewhere with `lab-attach.mjs --replay`.
set -u
say() { echo "[enclave self-test] $*"; }
V=/sys/firmware/efi/efivars/LoaderDevicePartUUID-4a67b082-0a4c-41cf-b6c7-440b29bb8c4f
ESP_TYPE=c12a7328-f81f-11d2-ba4b-00a0c93ec93b
udevadm settle --timeout=30 2>/dev/null
U=$(tail -c +5 "$V" 2>/dev/null | tr -d '\000' | tr A-F a-f)
case "$U" in *[!0-9a-f-]*|"") U=;; esac
# the partition the firmware started this image from when the boot stub recorded it, else every EFI system partition
if [ -n "$U" ] && [ -b "/dev/disk/by-partuuid/$U" ]; then C="/dev/disk/by-partuuid/$U"
else C=$(lsblk -rno PATH,PARTTYPE | awk -v t="$ESP_TYPE" 'tolower($2) == t { print $1 }'); fi
M=/run/enclave-esp; mkdir -p "$M"; F=
for d in $C; do
  mount -t vfat -o ro,nosuid,nodev,noexec "$d" "$M" 2>/dev/null || continue
  if [ -d "$M/EFI/enclave/lab" ]; then F=$d; fi
  umount "$M"; [ -n "$F" ] && break
done
[ -n "$F" ] || { say "no EFI/enclave/lab folder on a boot partition: nothing to do"; exit 0; }
mount -t vfat -o rw,nosuid,nodev,noexec,umask=077 "$F" "$M" || { say "cannot mount the boot partition"; exit 0; }
E=$M/EFI/enclave/lab
if [ -d "$E" ]; then
  export ENCLAVE_TPM_DIR=/run/enclave-tpm; mkdir -p "$ENCLAVE_TPM_DIR"; chmod 700 "$ENCLAVE_TPM_DIR"
  [ -s "$E/ek.crt" ] && cp "$E/ek.crt" "$ENCLAVE_TPM_DIR/ek.crt"
  set -- --tool /usr/lib/enclave/tpm-evidence.sh --save "$E/frame.json"
  N=$(head -c 64 "$E/nonce" 2>/dev/null); case "$N" in *[!0-9a-f]*|"") ;; *) [ ${#N} -eq 64 ] && set -- "$@" --nonce "$N";; esac
  [ -s "$E/images" ] && set -- "$@" --images-file "$E/images"
  [ -s "$E/roots.pem" ] && set -- "$@" --roots "$E/roots.pem"
  node /usr/lib/enclave/lab/linux/host/lab-attach.mjs "$@" > /run/enclave-selftest.txt 2>&1; rc=$?
  cp /run/enclave-selftest.txt "$E/report.txt"; sync
fi
umount "$M"
sleep 8   # let the boot messages finish so this is the last thing on the screen
if tail -n 1 /run/enclave-selftest.txt | grep -qE '^(ADMISSIBLE|NOT ADMISSIBLE)'; then
  grep -E '^(REFUSE|note|warn)' /run/enclave-selftest.txt | cut -c1-150
  say "$(grep -c '^pass' /run/enclave-selftest.txt) checks passed, $(grep -c '^REFUSE' /run/enclave-selftest.txt) refused"
  say "RESULT: $(tail -n 1 /run/enclave-selftest.txt)"
else
  say "RESULT: the exchange did not complete: $(grep -m 1 -E '^(ERROR|Error)' /run/enclave-selftest.txt | cut -c1-200)"
fi
say "record written. Press the power button once to switch off."
exit 0
