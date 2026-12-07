# Site release r8: an owner-only Shield host on Linux in the host list

Source change: main `7a3a22a8d`. Backported onto the r7 site source by `backport.py` (three files, which then equal
main's), built by `build.mjs` as an additive composite on the live r7 tree.

- CID `bafybeidipefp3bk3ej6wuz5patd53yjeurwitfvzkggg2dc4dycj44wray`, base r7
  `bafybeieafatljeedsrts2u4npvk4mfo7z76fopvy6fqkv3gliedzo7wobi`; 1,812 files, 83 added, only `js/boot.js` replaced.
- Activated 2026-12-07 07:01-07:04Z on us-west, ca-east, ap-southeast and eu-central with `run-activate.py`: each edge
  `apex-switched`, 1,812 files verified on the edge, 89 files verified over HTTPS; the r7 tree is kept on every edge.
  Evidence in `activation/`.
- By the site's name afterwards: `js/boot.js` and three of the new chunks match the release.

What it changes: the host list shows an owner-only `linux-host` row (Enclave Shield on Linux) to a connected wallet
that is the row's operator or an owner whose delegation the relay lists, by the rule an `hv-node` row already had. It
is not added to the public list. Against the live rows before activation: `nucbox` counted one hosted deployment and
was visible to the governance wallet and to the box's operator, not to another address.

Not done: the page was not opened in a browser with a wallet connected. The row's capacity reads "Availability
unknown" because the Linux host's agent reports no CPU or RAM figures. r8 is the base for the next site release.
