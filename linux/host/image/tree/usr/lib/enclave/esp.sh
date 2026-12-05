# /usr/lib/enclave/esp.sh - sourced. esp_device prints the partition that holds this host's EFI/enclave folder: the one
# the firmware started the image from when the boot stub recorded it, else the first EFI system partition that has
# the folder. Nothing on that partition is measured, and nothing read from it is trusted.
ESP_MNT=/run/enclave-esp
esp_device() {
  _v=/sys/firmware/efi/efivars/LoaderDevicePartUUID-4a67b082-0a4c-41cf-b6c7-440b29bb8c4f
  udevadm settle --timeout=30 2>/dev/null
  _u=$(tail -c +5 "$_v" 2>/dev/null | tr -d '\000' | tr A-F a-f)
  case "$_u" in *[!0-9a-f-]*|"") _u=;; esac
  if [ -n "$_u" ] && [ -b "/dev/disk/by-partuuid/$_u" ]; then _c="/dev/disk/by-partuuid/$_u"
  else _c=$(lsblk -rno PATH,PARTTYPE | awk 'tolower($2) == "c12a7328-f81f-11d2-ba4b-00a0c93ec93b" { print $1 }'); fi
  mkdir -p "$ESP_MNT"
  for _d in $_c; do
    mount -t vfat -o ro,nosuid,nodev,noexec "$_d" "$ESP_MNT" 2>/dev/null || continue
    if [ -d "$ESP_MNT/EFI/enclave" ]; then umount "$ESP_MNT"; readlink -f "$_d"; return 0; fi
    umount "$ESP_MNT"
  done
  return 1
}
esp_mount() { mount -t vfat -o "$2",nosuid,nodev,noexec,umask=077 "$1" "$ESP_MNT"; }   # esp_mount DEVICE ro|rw
