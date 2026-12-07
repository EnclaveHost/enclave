# The Linux host tenant lane on the live relay (2026-12-07)

The owner's decision of 2026-12-07 ("Open it to tenants", then "Yes, switch it on"). The live relay is not main's
`api-relay.js`, so the lane went on as a backport, as the Linux host attach did on 12-05.

- `backport.py LIVE OUT`: the lane's wiring (main 5ae598b08, 3310c51bb) onto the live file; every anchor must match once.
- `route_fix.py FILE`, `pool_fix.py FILE`: applied after it, in that order (below).
- New files beside it on the relay: `linuxhost-market.mjs`, `linuxhost-report.mjs`, both main's.
- The switch: `Environment=LINUXHOST_MARKET=1` in the unit's `linuxhost.conf` drop-in.
- Before: api-relay.js sha256 bfd4bcd770ca8119…; after the backport 1d9fc047fdfe792b…; after both fixes be3b9c4c9387576c….
  Backups on the relay: `.bak-linuxhost-20261205/tenant-lane-20261207/{api-relay.js.before,api-relay.js.lane-v1,linuxhost.conf.before}`.
- Each restart was gated on no waiting predictions in ten minutes and rolled back by itself if the unit was not
  active or did not log the lane's line.

What the first install showed, and why two fixes followed within the hour: with the NucBox opened (`scope=market`, six
slots of 2 vCPUs and 8 GB), `/route?cpuShare=0.05` answered `tunnel://nucbox` for any CPU deployment, and the claim
hints and the cheapest-host placement counted it too. It takes only a deployment that names `linux-host-vm` and its
operator is not excluded, so it must never be a default answer; its price (12 micro-USDC a second for the whole
offer) would have made it the cheapest for records it refuses. Now `/route` offers it only to
`isolation=linux-host-vm`, and the hint and placement pools leave it out: it claims by its own ledger pass.
After: `/route` CPU-only answers the phone tier as before, the GPU request metal0, and the named request the NucBox.

Not done by this: the site (r9 does not know the row's `market` field and has no control that writes
`linux-host-vm`), gas on the operator key, an app version that lists a Linux host launch, and the design's review gate.
