# Site release r11: an opened Linux Shield host reads "cpu", as the Windows Shield host does

Source change: `59a8a2f56` (branch `fix/linux-shield-cpu-pill`), one site file, `site/js/core/pool-badges.js`. The r11
source is the r10 source (`ops/linuxhost-market-site-r10/`) with that file replaced by the commit's, which r10's copy
was byte-identical to before the change. Built by `build.mjs` as an additive composite on the live r10 tree.

- CID `bafybeigwaamlj77ht3gx2kmbcddri4ccunzpt5a76yebxi5fgygu3esyey`, base r10
  `bafybeigbawnge32tyqejxp5zsmg7mfh7prqz3fhibe34qdms5nftuihysi`; 2,052 files, 80 added, only `js/boot.js` replaced.
- Activated 2026-12-07 on us-west, ca-east, ap-southeast and eu-central with `run-activate.py`: each edge
  `apex-switched`, 2,052 files verified on the edge, 87 files verified over HTTPS; the r10 tree is kept on every edge.
  Evidence in `activation/`.
- By the site's name afterwards: https://enclave.host/host opened in a browser with no wallet connected shows
  `nucbox` under the pill "cpu" with the class `ap-badge info` and the tooltip that begins "Enclave Shield on Linux".

Why: the pill read "cpu · operator not excluded" in amber. That named on one platform what is true of both Shield
hosts: the owner's own system is kept out by the measured host layer (a guest of the host image on Linux, the root
partition on Windows), the physical operator stays trusted, and both rows say `operatorExcluded: false`. The Windows
host's pill is "cpu" in Shield's colour, and the owner asked for the Linux host's to match.

What r11 changes: the pill's word and colour, and its tooltip, which now says the owner's own system runs as a guest of
the host image and is kept out of an app's VM, that there is no memory encryption, that the physical operator and the
host image remain trusted, and that the host takes only deployments that chose `linux-host-vm`.

Unchanged: the relay and its rows, the rule that a Linux host is chosen only by name, and the Pin panel, which still
reads "Run on a Linux host (operator not excluded)".

Not done: the design's stage 4 review, including the test that the owner's guest cannot read a tenant guest
(`docs/design/linux-shield-host.md`). The tooltip's sentence about the owner's system states the design, not that test.
The Pin panel was not opened in a browser. r11 is the base for the next site release.
