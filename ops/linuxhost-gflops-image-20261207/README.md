# Host image 2d58bec1 on the NucBox: the Linux Shield host states a measured GFLOPS (2026-12-08 05:33Z)

The owner's words: "gflops is reading blank", then "commit all changes and deployed to production. Get it working."

Source: `122400e31` and `04690d94d` (the lease service measures at start with the fleet's flops-probe under wasmtime and
`/availability` carries `nodeGflops`, `cpuGflopsFree`, `computeMeasure`; the image gains the official wasmtime v51.0.0,
pinned by digest, and the probe). Against the source of the image it replaces (65c38fbe), four files under `linux/`
differ and nothing else the image is built from.

- Bundled parts (`prebuild.sh`, on the workstation): `leased.bundle.mjs` cc54d632…, new `wasmtime` 64dae1cf… and
  `flops-probe.wasm` 20deffce…; node, the signer, the network agent, its two workers and `enclave-wg` are byte-identical
  to the installed image's.
- Built on the NucBox (`/var/lib/enclave/host-image/out-next11`):
  `2d58bec10320b815d7b8344931d169631ea867f121fce2d53e85c7432f7c3f76:8d00b60bec1f589bc6f341f7f1871961aa7126c7c99929730640456f8bff94cc`.
- Rehearsed: a lab build of the same source (`ff7123566499…`, software TPM authority, listed by no relay) booted in the
  VM rehearsal with hosting on and no reachable relay. The lease service logged "compute measured: 157.5 GFLOPS for 4
  copies, 39.4 each (1468 ms, 3 runs; flops-probe under this image's wasmtime, on the host)", then "not registered yet".
- Relay: the digest added to `RELAY_LINUXHOST_IMAGES` in the control VM's `linuxhost.conf` (backup
  `/opt/nan-relay/.bak-linuxhost-20261205/linuxhost.conf.before-2d58bec1`), one restart of `enclave-api-relay` with no
  prediction waiting; metal0, pixel10-pvm-cpu and nucbox re-attached.
- Signed under the Enclave Secure Boot Authority with one confirmation on the owner's Trezor (05:27:40Z), installed as
  `EFI/enclave/enclave-host.efi` with 65c38fbe as `enclave-host-prev.efi`, and the machine restarted through its guest.
- 05:33:10Z: attached as `nucbox` with measurement 2d58bec1…, self-test admissible. The row: `nodeGflops` 364.6,
  `cpuGflopsFree` 364.6, `computeMeasure` {measured, 364.6, 30.4 per vCPU, 12 copies}. https://enclave.host/host,
  no wallet connected: "nucbox … $0.04/hr for 48 GB / 365 gflops of CPU". The site needed no release.

Known and unchanged: the test app (0x856f02e9) was released at the restart because its image is served from the NucBox
itself and the public gateways answered 429; the host claims it again on a later pass. The registry price is still 12.
The second measurement (ten minutes after start, the higher figure kept) was not watched. No GPU is offered.
