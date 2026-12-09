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

## KVM Box on the NucBox (2026-12-09 09:27Z to 09:52Z)

The first app published in the unified form. KVM Box 0.10.0 (catalog `kvm-box`, app 0x8e8a1340…, index 3) is the
whole-VM image (root f38ae3da…, launch 20457b2f… at SVN 1) built from enclave-apps `kvm-box/vm` without the model
volume, wrapped for a Linux Shield host and rehearsed locally first (kit `~/enclave-nucbox-listing/kvm-box`).

- Image files (592 MB, content-addressed, manifest bafkreihwd3y6…) on the download host beside the test app's:
  `get.enclave.host/windows/lab-linuxhost/`. The host fetched them in about eight minutes.
- Owner transactions from 0x0b2d, one Trezor confirmation each, all succeeded: publishVersion 0x70cb6678…,
  setShares (GPU 0, CPU 170 unchanged) 0x4eb51d4f…, setAppRef to index 3 0xe69e2065…, gas reserve allowlist instead
  of self-hosted with every cap kept 0xf8e88051…, the NucBox operator allowed 0x1b61c2a6….
- 09:40:33Z claimed by `nucbox`; 09:49:07Z guest started with the listed launch; 09:50:53Z certificate for
  f9bb979a.app.enclave.host (ZeroSSL); routed through api.enclave.host/t/nucbox.
- https://f9bb979a.app.enclave.host answers 401 Basic "KVM Box"; signed in, `/vnc.html` is the desktop (noVNC, its
  websocket upgrades), `/api/desktop` reports fluxbox and Sunshine running on 2 vCPUs. Sunshine's serverinfo answers on
  47989 by the app's name through the edges.

Known: the catalog description still describes the native GPU profile; this version has no GPU and keeps nothing
between starts. The image sits on the NucBox itself, so after a restart the first fetch may fail and the host claims
again on a later pass. A Moonlight stream (pairing, picture) was not tried.

## KVM Box 0.10.1: a sign-in page instead of the browser prompt (2026-12-09 10:37Z)

The owner signed in through the browser's Basic prompt and it kept asking again with no reason given ("it should tell
me"). enclave-apps `8fbe412` (`kvm-box/guest/signin.go`, its test, `helper.go`; committed in the build checkout, NOT
pushed: the push to enclave-apps main was refused by this session's permission check) gives browsers a page with a
password field: a wrong password is answered on the page, the right one sets a session cookie (HttpOnly, Secure,
SameSite=Strict, 12 hours, in memory) and returns where the owner was going; after five wrong passwords in ten minutes
attempts are spaced two seconds apart. A client that sends the password in an Authorization header still works; no
response asks for the browser prompt.

- Image: root 2a6d987e…, launch b5b027d9… at SVN 1 (kernel and initrd unchanged), manifest bafkreig4sp62…, on the
  same download host. Rehearsed locally with the sign-in flow run against the live guest.
- Owner transactions: publishVersion 0.10.1 (index 4, with a description of this version: no GPU, software rendering,
  nothing kept between starts) 0x8d6e3ddb…, setAppRef 0xdab815e9….
- 10:38:09Z started on the NucBox. Live: a browser opening /vnc.html is sent to /signin; a wrong password gets 401 with
  "That password is not right"; the right one gets a session; /vnc.html 200, / goes to the desktop with autoconnect,
  the noVNC websocket upgrades, Sunshine's serverinfo answers by name.

## KVM Box 0.10.2: the sign-in form works from a browser (2026-12-09 10:58Z)

0.10.1's page sent `Referrer-Policy: no-referrer`, under which a browser posts a form with `Origin: null`, and the
gateway refuses any origin but the site's own: every sign-in from a browser answered "Origin refused". The scripted
checks had sent the site's origin themselves and missed it. enclave-apps `84ef253` (committed in the build checkout,
not pushed) sends `same-origin`; a null origin is still refused, and the test and the rehearsal's sign-in check now
derive the origin from the page's policy as a browser does (that check fails on 0.10.1 and passes on 0.10.2).

- Image root fb3c5dd3…, launch d81ddbde… at SVN 1; manifest bafkreigsm7ca…, same download host.
- Owner transactions: publishVersion 0.10.2 (index 5) 0x0cea376b…, setAppRef 0x6375d403….
- 10:58:23Z started on the NucBox. Live, with requests shaped like the browser's: policy same-origin, a wrong password
  answered on the page (401), the right one a session and /vnc.html 200, Origin: null refused (403).
- Not done: the form in a real browser. The session's built-in browser was not allowed to open the site.
