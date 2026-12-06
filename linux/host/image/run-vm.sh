#!/bin/sh
# linux/host/image/run-vm.sh IMAGE.efi STATE_DIR DB_CERT.pem - boots the host image in QEMU the way a real machine
# would: UEFI firmware with Secure Boot ON and only DB_CERT trusted, a TPM 2.0 (swtpm, with a lab CA's EK
# certificate), and the image as the only boot file on the only disk. The lab agent's port is forwarded to 127.0.0.1:7411.
# STATE_DIR must be somewhere the distribution lets swtpm write (on Ubuntu: under the home directory or /tmp).
# LAB: the software TPM's certificate chains to STATE_DIR/ca, never to a real maker.
set -eu
IMG=$1; ST=$2; DB=$3
mkdir -p "$ST/tpm" "$ST/ca"
if [ ! -s "$ST/tpm/tpm2-00.permall" ]; then
  cat > "$ST/localca.conf" <<E
statedir = $ST/ca
signingkey = $ST/ca/signkey.pem
issuercert = $ST/ca/issuercert.pem
certserial = $ST/ca/certserial
E
  printf 'create_certs_tool = /usr/share/swtpm/swtpm-localca\ncreate_certs_tool_config = %s\ncreate_certs_tool_options = /etc/swtpm-localca.options\n' "$ST/localca.conf" > "$ST/setup.conf"
  swtpm_setup --tpm2 --tpmstate "$ST/tpm" --config "$ST/setup.conf" --create-ek-cert --create-platform-cert --pcr-banks sha256 --overwrite >/dev/null
fi
# firmware variables with Secure Boot on and only our certificate enrolled (PK, KEK and db all DB_CERT: a lab)
if [ ! -s "$ST/vars.fd" ]; then
  virt-fw-vars --input /usr/share/OVMF/OVMF_VARS_4M.fd --output "$ST/vars.fd" --secure-boot \
    --set-pk 8be4df61-93ca-11d2-aa0d-00e098032b8c "$DB" --add-kek 8be4df61-93ca-11d2-aa0d-00e098032b8c "$DB" \
    --add-db 8be4df61-93ca-11d2-aa0d-00e098032b8c "$DB" >/dev/null
fi
# the image is one EFI file: give it a disk whose only partition is an ESP holding it as the fallback boot file, plus
# whatever STATE_DIR/lab holds as EFI/enclave/lab (the self-test's inputs; its record comes back in the same folder,
# read it with: mcopy -i STATE_DIR/disk.raw@@1M ::/EFI/enclave/lab/report.txt -)
D="$ST/disk.raw"; rm -f "$D"; truncate -s 1G "$D"
sgdisk -n 1:2048:0 -t 1:ef00 "$D" >/dev/null
mkfs.fat --offset 2048 -F 32 "$D" 1047535 >/dev/null
mmd -i "$D@@1M" ::/EFI ::/EFI/BOOT ::/EFI/enclave
mcopy -i "$D@@1M" "$IMG" ::/EFI/BOOT/BOOTX64.EFI
[ -f "$ST/owner-guest.conf" ] && mcopy -i "$D@@1M" "$ST/owner-guest.conf" ::/EFI/enclave/
[ -f "$ST/host.conf" ] && mcopy -i "$D@@1M" "$ST/host.conf" ::/EFI/enclave/
# hosting rehearsals: a throwaway operator key and the owner's hosting settings, as the boot partition would carry them
for f in operator.key proof.key apps.conf leased.env lease-gas.json delegations.json; do [ -f "$ST/$f" ] && mcopy -i "$D@@1M" "$ST/$f" ::/EFI/enclave/; done
if [ -d "$ST/lab" ]; then mmd -i "$D@@1M" ::/EFI/enclave/lab; for f in "$ST"/lab/*; do [ -f "$f" ] && mcopy -i "$D@@1M" "$f" ::/EFI/enclave/lab/; done; fi
if [ -d "$ST/lab/tenant" ]; then mmd -i "$D@@1M" ::/EFI/enclave/lab/tenant; for f in "$ST"/lab/tenant/*; do [ -f "$f" ] && mcopy -i "$D@@1M" "$f" ::/EFI/enclave/lab/tenant/; done; fi
swtpm socket --tpm2 --tpmstate dir="$ST/tpm" --ctrl type=unixio,path="$ST/swtpm.sock" --daemon --pid file="$ST/swtpm.pid"
# VM_REHEARSE_OWNER=1 gives the VM what the owner guest needs, to rehearse it: an emulated IOMMU, the disk as an
# NVMe controller and a USB controller (all three get handed to the inner guest), and more memory.
DISK="-drive if=virtio,format=raw,file=$D"; MACHINE=q35,accel=kvm,smm=on; MEM=4096; EXTRA=
if [ -n "${VM_REHEARSE_OWNER-}" ]; then
  DISK="-drive if=none,id=d0,format=raw,file=$D -device nvme,drive=d0,serial=enclave-lab"; MACHINE=q35,accel=kvm,smm=on,kernel-irqchip=split; MEM=12288
  EXTRA="-device intel-iommu,intremap=on,caching-mode=on -device qemu-xhci -vga std"
fi
exec qemu-system-x86_64 -name enclave-host-lab -machine $MACHINE -cpu host -smp 4 -m $MEM $EXTRA \
  -global driver=cfi.pflash01,property=secure,value=on \
  -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.secboot.fd \
  -drive if=pflash,format=raw,file="$ST/vars.fd" \
  $DISK \
  -chardev socket,id=tpm,path="$ST/swtpm.sock" -tpmdev emulator,id=tpm0,chardev=tpm -device tpm-tis,tpmdev=tpm0 \
  -netdev user,id=n0,hostfwd=tcp:127.0.0.1:7411-:7411 -device virtio-net-pci,netdev=n0 \
  -device virtio-rng-pci -display none -serial file:"$ST/console.log" -monitor unix:"$ST/mon",server,nowait
