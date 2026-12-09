# One Shield launch list, live on the relay and the NucBox (2026-12-09 07:15Z to 08:10Z)

The owner's words: "Enclave Shield is supposed to be OS agnostic. 'shield' and 'linuxHost' are the same thing", then
"Commit and deploy to production now".

Source: `0dd22a81b` on main. A whole-VM version lists every Shield launch of its image in `shield.launch`; an entry is
a boot under Hyper-V (`bootDigest`) or a boot under a Linux Shield host (`launchDigest`). The older separate
`linuxHost` section is still read. Runtime identities are unchanged.

## Relay (the control VM on the NucBox)

- 07:15:30Z: `linuxhost-market.mjs` (0347b9bf…) and `linuxhost-report.mjs` (6608dfe8…) replaced main's earlier copies
  (94544674…, 3c949230…, which were what was installed). One restart of `enclave-api-relay`, with no prediction
  waiting in the ten minutes before; the lane's line logged; metal0, custody-metal0 and nucbox re-attached.
  Backup: `/opt/nan-relay/.bak-linuxhost-20261205/shield-one-list-20261209/`.
- 07:48:35Z: host image `44f6eef9…` added to `RELAY_LINUXHOST_IMAGES` (eight listed), one more restart, same gate.
  Backup: `.bak-linuxhost-20261205/linuxhost.conf.before-44f6eef9`.

## Host image 44f6eef9 on the NucBox

`44f6eef95566ca326bb65aa607a75fbdc74a530dfda4fdfad967743ebc5ae627:8d00b60bec1f589bc6f341f7f1871961aa7126c7c99929730640456f8bff94cc`

- Source: the installed image's source (`ee304c838`, branch `feat/linuxhost-gflops`, not on main) with `0dd22a81b`
  picked on top.
- Bundled parts (`prebuild.sh` on the workstation): the bundler writes relative paths into its output, so the tree
  must sit where the last build's did, two levels below `wo/work`, with `network/node_modules` as a real directory.
  Built that way, the UNCHANGED source reproduced all five of the installed image's bundles byte for byte. With the
  change, one part differs: `leased.bundle.mjs` d984923a… (was cc54d632…), by 40 lines. Node, wasmtime, the probe,
  the signer, the network agent, its two workers and `enclave-wg` are byte-identical.
- Built on the NucBox (`/var/lib/enclave/host-image/out-next12`, log `~/build-next12.log`). The kernel is the same
  file as the installed image's. The build takes Ubuntu's packages as they are that day, so two also moved: dbus
  1.14.10-4ubuntu4.1 to 4.2 and libc6 / libc-bin 2.39-0ubuntu8.12 to 8.13. Nothing else in the 212 packages changed.
- Signed under the Enclave Secure Boot Authority with one confirmation on the owner's Trezor (07:49:44Z), installed as
  `EFI/enclave/enclave-host.efi` with 2d58bec1 as `enclave-host-prev.efi`, and the machine restarted through its guest.
- 07:54:28Z: attached as `nucbox` with measurement 44f6eef9…, self-test admissible, eligible, 369.1 GFLOPS.
- 08:10:21Z: the app already published in the older form, 0x856f02e9, was claimed and is served again
  (https://856f02e9.app.enclave.host answers 200). That is the proof that a version with a separate `linuxHost`
  section still runs under the new reader on both the relay and the host.

## Not done by this

- No version in the new form is published yet, so the new entry kind has run only in tests and in the local
  rehearsal of the KVM Box image (root f38ae3da…, launch 20457b2f…, SVN 1; `~/.cache/enclave-kvm-box-linuxhost`).
- KVM Box (0xf9bb979a) still points at a version that is not a whole-VM app. Publishing the new version, pointing the
  deployment at it and funding it are the owner's signatures.
- The Windows node, the SEV-SNP supervisor and the site were not released: none of them reads a Linux entry, and no
  published version has one inside `shield.launch` yet. A host without this reader refuses such a version.
- `feat/linuxhost-gflops` is still not on main, so main alone does not rebuild the installed image.
