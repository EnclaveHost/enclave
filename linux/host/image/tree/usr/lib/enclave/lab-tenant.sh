#!/bin/sh
# LAB: starts one tenant guest through the host service and leaves what it printed on the boot partition, so the
# stage 3 chain can be judged elsewhere: attach record (frame.json) -> host key -> the guest's report. It runs only
# when EFI/enclave/lab/tenant holds an initrd, a command line and a deployment; the kernel is that folder's, or the
# host's own when there is none. Nothing there is trusted: the host hashes what it boots and the report says so.
set -u
say() { echo "[enclave lab tenant] $*"; }
. /usr/lib/enclave/esp.sh
F=$(esp_device) || exit 0
esp_mount "$F" ro || exit 0
S=$ESP_MNT/EFI/enclave/lab/tenant
if [ ! -s "$S/initrd" ] || [ ! -s "$S/cmdline" ] || [ ! -s "$S/deployment" ]; then umount "$ESP_MNT"; exit 0; fi
G=/run/enclave/guests/lab; mkdir -p "$G"
cp "$S/initrd" "$S/cmdline" "$S/deployment" "$G/"; [ -s "$S/svn" ] && cp "$S/svn" "$G/"
if [ -s "$S/kernel" ]; then cp "$S/kernel" "$G/kernel"; else cp "$(ls /usr/lib/modules/*/vmlinuz | head -n 1)" "$G/kernel"; fi
umount "$ESP_MNT"
i=0; while [ ! -S /run/enclave/hostd.sock ] && [ $i -lt 20 ]; do sleep 1; i=$((i + 1)); done
R=$(node /usr/lib/enclave/hostctl.mjs launch lab); say "$R"
i=0; while [ $i -lt 60 ] && ! grep -q "ENCLAVE-REPORT" "$G/console.log" 2>/dev/null; do sleep 1; i=$((i + 1)); done
node /usr/lib/enclave/hostctl.mjs stop lab >/dev/null 2>&1
if esp_mount "$F" rw; then
  { echo "$R"; grep -a "ENCLAVE-" "$G/console.log" 2>/dev/null | tr -d '\r' | tail -n 5; echo "== console (end)"; tail -n 25 "$G/console.log" 2>/dev/null | tr -d '\r'; } > "$ESP_MNT/EFI/enclave/lab/tenant-result.txt"
  sync; umount "$ESP_MNT"
fi
if grep -q "ENCLAVE-REPORT" "$G/console.log" 2>/dev/null; then say "the guest got its report from the host"; else say "the guest printed no report"; fi
exit 0
