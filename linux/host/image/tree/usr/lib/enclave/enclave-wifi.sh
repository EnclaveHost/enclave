#!/bin/sh
# /usr/lib/enclave/enclave-wifi.sh - the host's wireless uplink. A network's name and key cannot live in a measured
# image (every host would share them, and they would be public), so they come from the boot partition:
# EFI/enclave/wifi/NAME.psk, in iwd's own format ([Security] PreSharedKey=... or Passphrase=...). That folder is
# not measured and not trusted: all it can do is choose which network the host talks through, and the network is
# never trusted anyway. With settings there the host keeps the wireless card (owner-guest.sh then gives the owner's
# system a virtual port instead); with none, the card is the owner's as before.
set -u
say() { echo "[enclave wifi] $*"; }
. /usr/lib/enclave/esp.sh
mkdir -p /run/enclave
F=$(esp_device) || exit 0
esp_mount "$F" ro || exit 0
# the owner's other unmeasured settings for this boot, for the parts that read them later: which relay and under
# what name (host.conf), and the endorsement certificate fetched earlier, if any
mkdir -p /run/enclave/boot
for o in host.conf lab/ek.crt; do
  [ -f "$ESP_MNT/EFI/enclave/$o" ] && [ "$(wc -c < "$ESP_MNT/EFI/enclave/$o")" -le 8192 ] && cp "$ESP_MNT/EFI/enclave/$o" "/run/enclave/boot/${o##*/}"
done
# hosting, only when the owner asks for it: the operator's key (and the proof key), the host images this operator
# admits, and where app images come from. Root's alone here; on the boot partition they are the owner's to guard.
# The owner turns hosting on by leaving apps.conf. The operator key is then this host's own: made here on the first
# such boot, kept on the boot partition beside the owner's settings, and never funded: a paymaster contract pays the
# registration and leases are paid for by the apps (leased.env carries those settings when the owner has them).
if [ -f "$ESP_MNT/EFI/enclave/apps.conf" ] && [ ! -s "$ESP_MNT/EFI/enclave/operator.key" ]; then
  K=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
  if [ "${#K}" -eq 64 ] && mount -o remount,rw "$ESP_MNT" 2>/dev/null; then
    ( umask 077; printf '0x%s\n' "$K" > "$ESP_MNT/EFI/enclave/operator.key" ); sync
    mount -o remount,ro "$ESP_MNT" 2>/dev/null; say "made this host's operator key"
  fi
  K=
fi
# the proof key, made the same way and for the same reason: the ledger takes no claim from a host that published none,
# and the registration (once per machine) is where it is published, so it has to exist before the lease service starts
if [ -f "$ESP_MNT/EFI/enclave/apps.conf" ] && [ ! -s "$ESP_MNT/EFI/enclave/proof.key" ]; then
  K=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
  if [ "${#K}" -eq 64 ] && mount -o remount,rw "$ESP_MNT" 2>/dev/null; then
    ( umask 077; printf '0x%s\n' "$K" > "$ESP_MNT/EFI/enclave/proof.key" ); sync
    mount -o remount,ro "$ESP_MNT" 2>/dev/null; say "made this host's proof key"
  fi
  K=
fi
# the key's public address beside it, so the owner (and a relay's operator list) can name this host's operator
# without ever reading the key
if [ -s "$ESP_MNT/EFI/enclave/operator.key" ] && [ ! -s "$ESP_MNT/EFI/enclave/operator-address.txt" ] && [ -f /usr/lib/enclave/operator-sign.mjs ]; then
  A=$(printf 'address' | node /usr/lib/enclave/operator-sign.mjs "$ESP_MNT/EFI/enclave/operator.key" 2>/dev/null | sed -n 's/.*"address":"\(0x[0-9a-f]\{40\}\)".*/\1/p')
  if [ -n "$A" ] && mount -o remount,rw "$ESP_MNT" 2>/dev/null; then
    printf '%s\n' "$A" > "$ESP_MNT/EFI/enclave/operator-address.txt"; sync; mount -o remount,ro "$ESP_MNT" 2>/dev/null; say "this host's operator is $A"
  fi
fi
for o in operator.key proof.key apps.conf leased.env lease-gas.json delegations.json lab/images; do
  [ -f "$ESP_MNT/EFI/enclave/$o" ] && [ "$(wc -c < "$ESP_MNT/EFI/enclave/$o")" -le 8192 ] && install -m 600 "$ESP_MNT/EFI/enclave/$o" "/run/enclave/boot/${o##*/}"
done
[ -f /run/enclave/boot/host.conf ] && cp /run/enclave/boot/host.conf /run/enclave/host.conf
n=0
if [ -d "$ESP_MNT/EFI/enclave/wifi" ]; then
  mkdir -p /var/lib/iwd; chmod 700 /var/lib/iwd
  for f in "$ESP_MNT"/EFI/enclave/wifi/*.psk; do
    [ -f "$f" ] && [ "$(wc -c < "$f")" -le 512 ] || continue
    cp "$f" /var/lib/iwd/ && chmod 600 "/var/lib/iwd/${f##*/}" && n=$((n + 1))
  done
fi
umount "$ESP_MNT"
[ $n -gt 0 ] || { say "no wireless settings on the boot partition: the wireless card is the owner's"; exit 0; }
ls /sys/class/ieee80211 2>/dev/null | grep -q . || modprobe -a iwlwifi 2>/dev/null
i=0; while [ $i -lt 15 ] && ! ls /sys/class/ieee80211 2>/dev/null | grep -q .; do sleep 1; i=$((i + 1)); done
ls /sys/class/ieee80211 2>/dev/null | grep -q . || { say "wireless settings found but no wireless card the host can drive: the card is the owner's"; exit 0; }
: > /run/enclave/host-wifi
systemctl start iwd.service
i=0; while [ $i -lt 40 ] && ! ip -4 -br addr 2>/dev/null | grep -E '^wl' | grep -q '[0-9]\.[0-9]'; do sleep 1; i=$((i + 1)); done
if ip -4 -br addr 2>/dev/null | grep -E '^wl' | grep -q '[0-9]\.[0-9]'; then say "the host is on the wireless network ($n known)"; else say "the host has the wireless card but no address yet ($n network(s) known)"; fi
exit 0
