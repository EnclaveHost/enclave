# Site release r9: owner-only Shield hosts in the public host list

Source change: main `f8f996a1a`. Backported onto the r8 site source by `backport.py` (two files), built by
`build.mjs` as an additive composite on the live r8 tree (`ops/linux-shield-host-site-r8/`).

- CID `bafybeiepszl2zab5uh2mxs3uilsenqzxjxemltfl2iaofn72a6cnpjozpe`, base r8
  `bafybeidipefp3bk3ej6wuz5patd53yjeurwitfvzkggg2dc4dycj44wray`; 1,892 files, 81 added, only `js/boot.js` replaced.
- Activated 2026-12-07 07:16-07:18Z on us-west, ca-east, ap-southeast and eu-central with `run-activate.py`: each edge
  `apex-switched`, 1,892 files verified on the edge, 87 files verified over HTTPS; the r8 tree is kept on every edge.
  Evidence in `activation/`.
- By the site's name afterwards: `js/boot.js` matches the release, and https://enclave.host/host opened in a browser
  with no wallet connected lists three hosts: metal0, pixel10-pvm-cpu and `nucbox` with the Owner-only badge.

What it changes: the host list shows a fresh owner-only Shield row (`hv-node` or `linux-host`) to every reader,
whatever wallet is connected, as a status row: the Owner-only badge, its count of hosted deployments and "Hosting for
authorized owners. Unavailable for general deployments." It is never a marketplace row: eligibility, pricing and
placement are untouched. The NucBox's capacity reads as dashes because the Linux host's agent reports no CPU or RAM
figures. r9 is the base for the next site release.
