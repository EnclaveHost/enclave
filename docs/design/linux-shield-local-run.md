# `enclave run` on a Linux Shield host (candidate)

Status (2026-12-22): **design, stage 1 in progress.** Nothing here is deployed or qualified. It extends the
candidate `enclave run` line (`cli/local-run`, `cli/run-local.mjs`) and the Linux host image
([linux-shield-host.md](linux-shield-host.md)).

## Why

`enclave run` boots one app in its own measured guest on the developer's machine, and today it can only do that in an
SEV-SNP guest. A Linux Shield host (the NucBox: an AMD client CPU with no SNP, a firmware TPM, the Enclave host image)
is attested through its TPM and its own measured image. The image's host service (`hostd`) is already the only
process that starts guests there, and it signs a report for each one (`linux-host-vm-v1`, stage 3 of the host design).
What is missing is a way for the machine's OWNER to run an app there with `enclave run`, the way the same app runs on
an SNP machine, and to reach the GPUs the image hands to the owner's own system.

The first app is eyesoff-ai with Qwen4-35B-A3B on the NucBox's ten Radeon Pro WX 9100 cards (Vega10, Vulkan only).

## The shape

On an SNP machine the developer's system is the host: it builds the image, starts QEMU, runs the forwarders
(`fwd`: loopback TCP to the guest's vsock 443; `local-forward`: the guest's measured routes to loopback TCP), the
plain engine copies and the Shield worker. On a Linux Shield host the owner's system is itself a guest of the host
image, and only `hostd` may start an attested guest. So the work is split:

```
owner's system (Ubuntu guest, CID 3)          host image (hostd)                     the app's guest (CID n)
  enclave run: builds the image,   --owner port-->  launches it, hashes kernel/        dominit + front + wasmtime
  serves model volumes (NBD)       <--vsock-------  initrd/cmdline, signs reports     report: virtio port enclave.report
  fwd (TCP -> vsock 2:F)           ---vsock 2:F-->  relay: owner CID only -> n:443 --> front, TLS, port 443
  local-forward (vsock 3:P -> TCP) <--vsock 3:P---  relay: guest n only -> 3:P     <-- routes (vsock 2:P)
  plain engine copies (GPUs)                                                          ENCLAVE_NN_PLAIN_ADDR via routes
```

* **The owner port.** `owner-guest.sh` gives the owner's system a virtio serial port, `enclave.owner`, whose other
  end is a socket only `hostd` listens on. Whoever holds the owner's system is the owner: that is already what the
  image assumes when it hands it the GPUs and the rest of the machine. Over it the owner can upload a guest
  (kernel, initrd, command line, memory, vCPUs, its model volumes and its port map), launch, stop and list it, and
  read the host's attach evidence for a nonce. No tenant guest has this port.
* **vsock as the switch.** The owner's system and each owner-launched guest get a vsock device. Guests cannot reach
  each other over vsock, so `hostd` relays named ports, and each relay checks the PEER CID: the front relay accepts
  only the owner's CID and dials the guest's port 443; a route relay accepts only that guest's CID and dials the
  owner's port. The relay is a small static Go program in the image (`vsockrelay`), started per launch under the
  guest's own user id. The owner's side is unchanged from SNP: `fwd -cid 2 -port F` and `local-forward` listening
  on vsock, so the plain engines, the router and the Shield worker (stage 2) stay where the GPUs are.
* **Model volumes** stay on the owner's disk. They are dm-verity images whose root hash is in the measured command
  line, so the disk is the guest's to verify and the host's storage is not trusted with them. The guest's QEMU opens
  each one as a read-only NBD disk over a unix socket that a relay joins to an NBD server in the owner's system
  (vsock), with the same `mv<root>` serial the SNP launcher uses.
* **The report.** The guest's front asks `hostd` through the virtio port `enclave.report` (64 bytes in, a 240-byte
  report out, signed by the host key the attach binds to PCR 15). An owner launch names no deployment: the report's
  deployment field is zero, which the front reads the way it reads a zero SNP HOST_DATA (a local run: the bundle's
  measured config). The launch digest is sha256 over the kernel, initrd and command line hashes, which `enclave run`
  computes itself before it uploads them.
* **Verification.** `enclave local connect` checks the guest's report under the host key, that key against the
  host's attach evidence for a fresh nonce (`relay/linuxhost-verify.mjs`: EK chain, credential possession, the quote
  over the boot PCRs and PCR 15, an image digest the owner pinned), and the launch digest against the one it
  predicted. A host whose attach does not verify gets no connect.

## Stages

1. **Shield off.** eyesoff-ai's own guest on the host image, with every session on plain engine copies in the owner's
   system on the Vulkan cards (unmasked: the owner's system sees the tokens; the app, its config and its code run in
   the attested guest). Needs: the owner port and owner launches in `hostd`, vsock relays, NBD volume disks,
   a `linux-host` report source in the per-app front, a `linux-host` backend in `enclave run`, and a Vulkan engine
   path for the plain copies.
2. **Shield on.** The Shield worker in the owner's system on a Vulkan card, reached by the same relays; needs a
   64-wide subgroup path in the Vulkan worker (Vega has no subgroup size 32) and is measured separately.

## What this does not change

The tenant lane (leases from the ledger) and its guests are untouched: tenant guests get no owner port and no
vsock. An owner launch is never a lease and is never claimed or paid for.
