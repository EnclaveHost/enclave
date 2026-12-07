# Site release r10: an opened Linux Shield host is listed, and chosen only by name

Source change: main `b04ad0a4b` (`site_change.py`, the replacements main took). Backported onto the r9 site source by
`backport.py` (five files: the same replacements, plus the options reader and pool pill main had from `5ae598b08`),
built by `build.mjs` as an additive composite on the live r9 tree (`ops/public-owner-host-site-r9/`). After the
backport the four core files are byte-identical to main's; `deployments.js` differs from main's as r9's did.

- CID `bafybeigbawnge32tyqejxp5zsmg7mfh7prqz3fhibe34qdms5nftuihysi`, base r9
  `bafybeiepszl2zab5uh2mxs3uilsenqzxjxemltfl2iaofn72a6cnpjozpe`; 1,972 files, 81 added, only `js/boot.js` replaced.
- Activated 2026-12-07 on us-west, ca-east, ap-southeast and eu-central with `run-activate.py`: each edge
  `apex-switched`, 1,972 files verified on the edge, 87 files verified over HTTPS; the r9 tree is kept on every edge.
  Evidence in `activation/`.
- By the site's name afterwards: `js/boot.js` names `boot-linuxhost-market-r10.js`, and https://enclave.host/host
  opened in a browser with no wallet connected lists metal0, `nucbox` ("$0.04/hr for 40 GB / — gflops of
  cpu · operator not excluded") and pixel10-pvm-cpu.

Why: with the relay's tenant lane on (`ops/linuxhost-tenant-lane-relay-20261207`), the opened NucBox's row is eligible
and serving. On r9 that row was in neither list of the host page (owner-only, and no longer a status row), and the deploy
page's ranking put it first for any CPU-only app and quoted its price, from the lane going on (about 20:38Z) until this
release: such a deployment was never claimed by the NucBox, which takes only a record that names its backend, but the
page named it as the target and sized the quote on it.

What r10 changes:
- No ranking, quote, resource plan or move target offers a `linux-host` row to a deployment that did not name
  `linux-host-vm`, and one that did is offered only opened Linux hosts.
- The host list shows an opened Linux host as a marketplace row under the pill "cpu · operator not excluded".
- The Pin panel has "Run on a Linux host (operator not excluded)". It writes `isolation.require: "linux-host-vm"` alone,
  clears and disables the TEE requirements, saves no placement pin and sends no claim hint (the host claims by its own
  ledger pass), and says the machine's operator can read what runs there.

Not checked in a browser: the Pin panel and the deploy form's target line, which need a connected wallet and a
deployment; they are covered by `test/linuxhost-site-lane.test.mjs` and by running the ranking on the live rows. The
deploy form itself has no Linux choice: an owner deploys, then chooses it in Pin. The Linux host reports no compute
figure, so its row reads "— gflops" and the resource planner sizes nothing on it. r10 is the base for the next site
release.
