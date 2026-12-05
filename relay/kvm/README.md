# The control and storage VMs under KVM

The relay (`api.enclave.host`) and the Sia indexer are two Ubuntu VMs, `enclave-control` and `enclave-storage`. They
were made as Hyper-V VMs on the NucBox's Windows install. These two units run the same disks under QEMU/KVM on a
Linux host, which is how they have run on the NucBox's Ubuntu install since 2026-12-04.

This is the control plane only. It does not make the Linux machine a host: no host kind without a confidential
processor is admitted from Linux (see `README.md` and `isolation/DESIGN.md`).

What the units assume:

- `/var/lib/enclave/vm/NAME.qcow2`: the VM's disk, converted from the Hyper-V file. A disk copied from a Windows
  install that was not shut down cleanly needs `qemu-img check -r all` on the copy first.
- `NAME.seed.iso`: the VM's cloud-init seed, unchanged. `NAME.vars.fd`: a copy of `OVMF_VARS_4M.fd`.
- `GUEST_MAC`: the address in the guest's `/etc/netplan/50-cloud-init.yaml`. The guest names its interface by that
  address and has no network without it.
- User-mode networking. Both VMs only dial out (reverse SSH tunnels to the edges), so the host needs no bridge, NAT
  or open port. The guest's SSH is on the host's loopback: 32422 (control), 32424 (storage).
- Packages: `qemu-system-x86 qemu-utils ovmf socat`; the unit's user is in group `kvm`.

The Windows copies of the disks are not touched and go stale from the day the KVM copies start. Do not start both
copies of a VM at once: they hold the same keys and the same edge tunnels. Before going back to Windows, stop these
units and carry the disks back, or accept the older state.

The edges' side of these tunnels, and the watchdog that frees a dead session's ports, is in `relay/edge/`.
