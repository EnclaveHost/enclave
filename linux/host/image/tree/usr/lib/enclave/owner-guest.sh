#!/bin/sh
# /usr/lib/enclave/owner-guest.sh start|stop|after - the machine owner's own system, run as a guest of the host image.
# The owner keeps their machine: their disks, USB, wireless and add-in graphics cards are handed to the guest whole
# (vfio-pci), and the guest's firmware boots their disk as the machine's firmware used to. The host keeps the
# processor's own graphics (its console), the wired network ports, the TPM and whatever memory is reserved for it.
# The guest is no more trusted than a tenant: every device it holds sits behind the IOMMU.
#
# It runs only when EFI/enclave/owner-guest.conf exists on the boot partition. That file is not measured and decides
# nothing a tenant depends on: reserve_gib=N (memory kept from the guest, 4 to 64, default 12), skip=ADDRESS lines
# (a device to leave alone), after_guest=reboot (restart the machine when the guest switches itself off, instead of
# switching it off) and give_up_min=N (1 to 240: restart the machine N minutes after the guest starts, whatever
# happened; for trying this on a machine nobody is standing at) and guest_nic=yes (give the guest a virtual network
# port through the host). Which devices go is decided here, by class. When the host runs its own wireless uplink
# (enclave-wifi.sh: settings in EFI/enclave/wifi), the wireless card stays with the host and the guest gets the
# virtual port instead: one card cannot serve both.
#   plan   prints which devices start would hand over and changes nothing (any machine, any system)
#   start  finds the devices, binds them to vfio-pci and becomes the guest
#   stop   asks the guest to shut down (the power button does this through the unit)
#   after  returns the boot disk to the host, leaves the host's log in EFI/enclave/lab/host-log.txt, and switches the
#          machine off when the guest switched itself off
set -u
. /usr/lib/enclave/esp.sh
R=/run/enclave-owner-guest
say() { echo "[enclave owner guest] $*"; echo "$(date -u +%H:%M:%S) $*" >> "$R/host.log"; }
pci_of_block() { readlink -f "/sys/class/block/$1/device/device" 2>/dev/null | sed 's|.*/||'; }

# every memory window of the device has an address (the kernel could place it)
placed() { awk '{ if ($3 != "0x0000000000000000" && $1 == "0x0000000000000000" && $2 != "0x0000000000000000") bad = 1 } END { exit bad }' "$1/resource"; }
# A card the kernel could not place at the size it powers up with (several 16 GB windows behind one switch do not
# always pack): try the smaller sizes its resizable window 0 offers, largest first. The owner's system then sees that
# size. Needs no driver on the device.
fit() {
  placed "$1" && return 0
  [ -e "$1/resource0_resize" ] || return 1
  mask=$((0x$(cat "$1/resource0_resize"))); b=20
  while [ $b -ge 0 ]; do
    if [ $((mask >> b & 1)) = 1 ]; then
      echo $b > "$1/resource0_resize" 2>/dev/null
      placed "$1" && { say "placed ${1##*/} with its window 0 at $((1 << b)) MiB"; return 0; }
    fi
    b=$((b - 1))
  done
  return 1
}

select_and_bind() {
  [ -n "${LAST-}" ] || { : > "$R/devices"; n=0; }
  for d in /sys/bus/pci/devices/*; do
    a=${d##*/}; c=$(cat "$d/class")
    case "$c" in
      0x0108*|0x0c0330|0x0280*) ;;                                   # NVMe, USB (xHCI), wireless
      0x03*) [ "$(cat "$d/boot_vga" 2>/dev/null)" = 1 ] && continue;; # graphics, except the console's
      *) continue;;
    esac
    echo "$SKIP" | grep -qx "$a" && { say "skip $a (owner-guest.conf)"; continue; }
    case "$c" in 0x0280*) [ -e /run/enclave/host-wifi ] && { [ -z "${LAST-}" ] && say "keep $a: the wireless card is the host's uplink"; continue; };; esac
    [ "$a" = "${BOOT-}" ] && [ -z "${LAST-}" ] && [ -z "${PLAN-}" ] && continue   # the boot disk goes last (see start)
    [ -n "${LAST-}" ] && [ "$a" != "$BOOT" ] && continue
    [ -d "$d/iommu_group" ] || { say "skip $a: not behind the IOMMU"; continue; }
    ok=1; for g in "$d"/iommu_group/devices/*; do [ "${g##*/}" = "$a" ] && continue; case "$(cat "$g/class")" in 0x0604*) ;; *) ok=0;; esac; done
    [ $ok = 1 ] || { say "skip $a: shares its IOMMU group with another device"; continue; }
    [ -n "${PLAN-}" ] && { n=$((n + 1)); echo "would hand over $a (class $c, now $(basename "$(readlink "$d/driver" 2>/dev/null)" 2>/dev/null))"; continue; }
    echo vfio-pci > "$d/driver_override"
    [ -e "$d/driver" ] && echo "$a" > "$d/driver/unbind"
    fit "$d" || { say "skip $a: the host kernel could not give it address space"; echo > "$d/driver_override"; continue; }
    echo "$a" > /sys/bus/pci/drivers_probe
    [ "$(basename "$(readlink "$d/driver" 2>/dev/null)")" = vfio-pci ] || { say "skip $a: vfio-pci did not take it"; echo > "$d/driver_override"; continue; }
    n=$((n + 1)); echo "$a $c" >> "$R/devices"; say "hand over $a (class $c)$([ "$a" = "$BOOT" ] && echo ', the boot disk')$(case "$c" in 0x03*) read -r w0 w1 w2 < "$d/resource"; echo ", window 0 of $(( (w1 - w0 + 1) / 1048576 )) MiB";; esac)"
  done
}

plan() { R=$(mktemp -d); PLAN=1; SKIP=; BOOT=; say() { echo "$*"; }; select_and_bind; echo "$n device(s)"; rm -rf "$R"; }

start() {
  mkdir -p "$R"; : > "$R/host.log"
  F=$(esp_device) || { say "no EFI/enclave folder on a boot partition: not started"; exit 0; }
  esp_mount "$F" ro || { say "cannot mount the boot partition"; exit 0; }
  C=$ESP_MNT/EFI/enclave/owner-guest.conf
  [ -f "$C" ] || { umount "$ESP_MNT"; say "no owner-guest.conf: the owner guest is not enabled"; exit 0; }
  RES=$(sed -n 's/^reserve_gib=\([0-9]\{1,2\}\)$/\1/p' "$C" | head -n 1); SKIP=$(sed -n 's/^skip=\(0000:[0-9a-f:.]\{7\}\)$/\1/p' "$C")
  AFTER=$(sed -n 's/^after_guest=\(reboot\|poweroff\)$/\1/p' "$C" | head -n 1); GIVEUP=$(sed -n 's/^give_up_min=\([0-9]\{1,3\}\)$/\1/p' "$C" | head -n 1)
  NIC=$(sed -n 's/^guest_nic=\(yes\)$/\1/p' "$C" | head -n 1); [ -e /run/enclave/host-wifi ] && NIC=yes
  umount "$ESP_MNT"; : > "$R/started"; echo "${AFTER:-poweroff}" > "$R/after_guest"
  if [ -n "$GIVEUP" ] && [ "$GIVEUP" -ge 1 ] && [ "$GIVEUP" -le 240 ]; then
    say "give_up_min=$GIVEUP: the machine restarts in $GIVEUP minutes whatever happens"
    systemd-run --quiet --collect --unit enclave-owner-giveup --on-active="${GIVEUP}min" /bin/sh -c 'echo reboot > /run/enclave-owner-guest/after_guest; systemctl reboot'
  fi
  [ -n "$RES" ] && [ "$RES" -ge 4 ] && [ "$RES" -le 64 ] || RES=12
  # by its own identifier: when the disk comes back to the host it may get another name
  echo "/dev/disk/by-partuuid/$(lsblk -no PARTUUID "$F")" > "$R/esp"; BOOT=$(pci_of_block "$(lsblk -no PKNAME "$F")"); echo "$BOOT" > "$R/bootdisk"
  [ -e /dev/kvm ] || modprobe kvm_amd 2>/dev/null || modprobe kvm_intel 2>/dev/null
  [ -e /dev/kvm ] || { say "FAILED: no KVM on this machine"; exit 1; }
  ls /sys/kernel/iommu_groups/ 2>/dev/null | grep -q . || { say "FAILED: the IOMMU is off (firmware setting), no device can be handed over"; exit 1; }
  # disable_idle_d3: a device waiting for the guest stays powered. Left to sleep, a USB4 controller could not be woken
  # when the guest opened it a few seconds later (NucBox, 2026-12-05: "error getting device from group").
  modprobe vfio-pci disable_idle_d3=1 || { say "FAILED: no vfio-pci"; exit 1; }
  select_and_bind
  # give a cabled port a few seconds to get its address, so the first log can say what the host's network is
  i=0; while [ $i -lt 12 ] && ! ip -4 -br addr 2>/dev/null | grep -v '^lo ' | grep -q '[0-9]\.[0-9]'; do sleep 1; i=$((i + 1)); done
  # a first copy of the log while the boot disk is still the host's: if the guest never comes up and the machine is
  # switched off by hand, this is what is left
  if esp_mount "$F" rw 2>/dev/null; then
    mkdir -p "$ESP_MNT/EFI/enclave/lab"
    { cat "$R/host.log"; echo "== the host's network"; ip -br addr 2>/dev/null | grep -v '^lo '; ip route 2>/dev/null | head -n 4
      echo "dns: $(resolvectl dns 2>/dev/null | grep -v ': *$' | tr '\n' ' ')"; echo "clock synchronised: $(timedatectl show -p NTPSynchronized --value 2>/dev/null)"
      # (not "does the relay answer": on a machine whose own guest runs the relay it cannot, before that guest starts)
      echo "names resolve: $(getent hosts api.enclave.host >/dev/null 2>&1 && echo yes || echo no)"
      echo "listening: $(ss -Hltn 2>/dev/null | awk '{ print $4 }' | tr '\n' ' ')"
      echo "== kernel: devices and IOMMU (before the guest starts)"; journalctl -b -k --no-pager 2>/dev/null | grep -iE "pci |pci[_:]|vfio|iommu|AMD-Vi|DMAR|BAR|bridge window|kvm|Command line" | cut -c1-200 | head -n 2500; } > "$ESP_MNT/EFI/enclave/lab/host-log-start.txt" 2>/dev/null
    sync; umount "$ESP_MNT"
  fi
  LAST=1; select_and_bind; LAST=
  [ $n -gt 0 ] || { say "FAILED: no device to hand over"; exit 1; }
  grep -q "^$BOOT " "$R/devices" || { say "FAILED: the boot disk $BOOT could not be handed over"; exit 1; }
  TOTAL=$(awk '/^MemTotal:/ { print int($2 / 1048576) }' /proc/meminfo); MEM=$((TOTAL - RES))
  [ $MEM -ge 2 ] || { say "FAILED: $TOTAL GiB of memory leaves nothing for the guest after $RES GiB reserved"; exit 1; }
  CPUS=$(nproc); TH=$(lscpu -p=CORE 2>/dev/null | grep -v '^#' | sort | uniq -c | awk 'NR == 1 { print $1 }'); [ "${TH:-1}" = 2 ] && [ $((CPUS % 2)) = 0 ] || TH=1
  cp /usr/share/OVMF/OVMF_VARS_4M.fd "$R/vars.fd"
  set -- -name enclave-owner -machine q35,accel=kvm -cpu host,host-phys-bits=on -smp "$CPUS,sockets=1,cores=$((CPUS / TH)),threads=$TH" -m "${MEM}G" \
    -nodefaults -display none -vga none -serial "file:$R/console.log" -qmp "unix:$R/qmp,server,nowait" -rtc base=utc \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd -drive "if=pflash,format=raw,file=$R/vars.fd" \
    -fw_cfg name=opt/ovmf/X-PciMmio64Mb,string=262144 -device virtio-rng-pci
  # Graphics cards share root ports, up to four per port as functions of one slot. Every root port with a card that has
  # an I/O BAR takes a 4 KB I/O window, and the guest firmware (OVMF on q35) has 40 KB in all: from ten cards on, one
  # per port, it stalls while placing resources and prints nothing (NucBox, 2026-12-21: nine boot, ten do not). Sharing
  # a port, four cards need one window. Disks, USB and wireless keep a port each.
  i=0; g=0; gp=0; while read -r a c; do
    case "$c" in
      0x03*)
        [ $((g % 4)) = 0 ] && { i=$((i + 1)); gp=$i; set -- "$@" -device "pcie-root-port,id=rp$i,chassis=$i,slot=$i,bus=pcie.0"; }
        set -- "$@" -device "vfio-pci,host=$a,bus=rp$gp,addr=0.$((g % 4)),multifunction=on,rombar=0"; g=$((g + 1));;
      *) i=$((i + 1)); set -- "$@" -device "pcie-root-port,id=rp$i,chassis=$i,slot=$i,bus=pcie.0" -device "vfio-pci,host=$a,bus=rp$i$([ "$a" = "$BOOT" ] && echo ,bootindex=1)";;
    esac
  done < "$R/devices"
  # the guest's way out when it has no card of its own: QEMU's built-in address translation over the host's uplink.
  # Nothing reaches the guest from outside through it, and the host forwards nothing.
  if [ "$NIC" = yes ]; then set -- "$@" -netdev user,id=own0 -device virtio-net-pci,netdev=own0,mac=52:54:00:0e:0c:01; say "the guest gets a virtual network port through the host"; fi
  # The owner port (docs/design/linux-shield-local-run.md): a virtio serial port "enclave.owner" to hostd, through
  # which the owner launches app guests of their own on this host, and vsock (CID 3) to reach them. Last, so the
  # devices above keep the slots (and the guest's interface names) they had.
  set -- "$@" -device vhost-vsock-pci,guest-cid=3 -device virtio-serial-pci,id=ownser \
    -chardev socket,id=ownport,path=/run/enclave/owner.sock,reconnect=2 -device virtserialport,bus=ownser.0,chardev=ownport,name=enclave.owner
  say "starting the owner's system: $MEM GiB, $CPUS processors, $n devices ($RES GiB kept by the host)"
  : > "$R/running"
  exec qemu-system-x86_64 "$@"
}

stop() {
  [ -S "$R/qmp" ] || exit 0
  say "asking the owner's system to shut down"
  node /usr/lib/enclave/qmp.mjs "$R/qmp" system_powerdown || true
  P=${MAINPID-}; [ -n "$P" ] || exit 0
  i=0; while [ -d "/proc/$P" ] && [ $i -lt 120 ]; do sleep 1; i=$((i + 1)); done
  [ -d "/proc/$P" ] && { say "it did not shut down in two minutes: stopping it"; node /usr/lib/enclave/qmp.mjs "$R/qmp" quit || true; sleep 3; }
  exit 0
}

after() {
  [ -e "$R/started" ] || exit 0
  say "the owner's system ended (${SERVICE_RESULT-?} ${EXIT_STATUS-?})"
  B=$(cat "$R/bootdisk" 2>/dev/null); d=/sys/bus/pci/devices/$B
  if [ -n "$B" ] && [ -d "$d" ]; then   # the boot disk comes back to the host so the log can be left on it
    echo > "$d/driver_override"; [ -e "$d/driver" ] && echo "$B" > "$d/driver/unbind"; echo "$B" > /sys/bus/pci/drivers_probe
    udevadm settle --timeout=20 2>/dev/null; F=$(cat "$R/esp"); i=0; while [ ! -b "$F" ] && [ $i -lt 20 ]; do sleep 1; i=$((i + 1)); done
    if esp_mount "$F" rw 2>/dev/null; then
      mkdir -p "$ESP_MNT/EFI/enclave/lab"
      { cat "$R/host.log"; echo "== guest console (last lines)"; tail -n 60 "$R/console.log" 2>/dev/null; echo "== kernel: devices and IOMMU"; journalctl -b -k --no-pager 2>/dev/null | grep -iE "pci |pci[_:]|vfio|iommu|AMD-Vi|DMAR|BAR|bridge window|kvm" | cut -c1-200 | head -n 1500; echo "== host journal (end)"; journalctl -b --no-pager 2>/dev/null | grep -vE 'audit\[|audit:' | tail -n 600; } > "$ESP_MNT/EFI/enclave/lab/host-log.txt" 2>/dev/null
      sync; umount "$ESP_MNT"
    fi
  fi
  rm -f "$R/started"
  systemctl is-system-running 2>/dev/null | grep -q stopping && exit 0   # the host is already on its way down
  if [ -e "$R/running" ] && [ "${EXIT_STATUS-1}" = 0 ]; then   # the guest switched itself off: so does the machine (or it restarts, if asked)
    if [ "$(cat "$R/after_guest" 2>/dev/null)" = reboot ]; then systemctl reboot --no-block; else systemctl poweroff --no-block; fi
  else say "FAILED: the owner's system did not run. The host's log is in EFI/enclave/lab/host-log.txt. Press the power button once to switch off."; fi
  exit 0
}

case "${1-}" in plan) plan;; start) start;; stop) stop;; after) after;; *) echo "usage: owner-guest.sh plan|start|stop|after" >&2; exit 2;; esac
