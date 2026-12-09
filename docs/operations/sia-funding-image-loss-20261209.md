# Lost app images: the Sia indexer ran out of funds (found 2026-12-09)

## What was seen

On 2026-12-09, after their pins to the gone k11-4 node were removed, ipns-publisher (0xd9798e4c) and
api-mcp-adapter (0xa69dcbba) could not start on metal0: their app images did not answer at `ipfs.enclave.host`, the
public gateways only rate-limited, and no IPFS peer provided them. A check of every image the owner ever published
(526 catalog versions) found five WASM images stored between 2026-10-22 and 2026-11-24 missing: enclavedns 0.1.5,
ipns-publisher 1.0.6 and 1.0.7, kvm-box 0.9.1 and api-mcp-adapter 1.0.1. They had been stored: on 2026-11-19 the relay
read the ipns-publisher 1.0.6 image from the store, and k11-4 ran 1.0.7 from it. Other images stored the same days
survived. (Whole-VM manifests, `bafkrei…`, live on the VM download store by design and are not part of this.)

## Why

`ipfs.enclave.host` is s3-ipfs-adapter over sia-s3 since 2026-10-15, and sia-s3 keeps its data on Sia through one
self-run indexer (indexd, `sia.enclave.host`, on nan until 2026-10-19 and since then in the `enclave-storage` VM).
The indexer's wallet was funded once, about 6,244 SC on 2026-10-14; most of it is escrow in the contracts it forms.

- From **2026-11-11** the indexer could not renew contracts: 17,716 renewals refused with "not enough funds: inputs
  2-3 SC < needed 8-17 SC", against 65 renewals that succeeded (to 2026-12-09).
- Lapsed contracts end the hosts' obligation to keep their sectors. On **2026-11-17 and 11-18** the indexer tried to
  migrate 4,631 slabs and could not: 5-9 of the 10 shards a slab needs were left.
- An object whose slabs cannot be rebuilt is unreadable and leaves the index, so the adapter answers 404. Which objects
  went depended on which hosts held their shards, so the losses looked random within the window.

No cleanup or delete removed them: R2 (the store before 2026-10-15) has no object newer than 2026-10-14, and nothing
in the adapter or sia-s3 deletes pins on a schedule.

On 2026-12-09 the wallet held 690.7 SC spendable (escrow came back as contracts expired) and no renewal had been
refused since the storage VM restarted; 52 of 78 contracts were good. The next renewal round needs about 884 SC
(52 x 17 SC), so without a top-up it fails again.

## What was done (2026-12-09)

- **The images**: the exact original files were found locally (`~/enclave-prod/ipns-publisher-v107`, the 11-24 deploy
  tree for api-mcp-adapter, and enclave-rpc's release manifest in `ops/rpc-snp-prod-r7/release-r17-32g`, which had only
  ever been pinned on the host that built it). Each hashes to its published CID and is re-stored through the gateway
  with an owner-signed upload token; no app was rebuilt and no version changed.
- **`scripts/storage/storage-watch.mjs`**, hourly as the user timer `enclave-storage-watch` on the owner's workstation:
  the indexer's spendable balance against the next renewal round, renewals refused for lack of funds in the last two
  hours, the indexer running; every image a live deployment runs must answer; every answering image is copied once to
  `~/enclave-image-archive` (checked against its CID, listed in `INDEX.tsv`). Each run is one journal line per check;
  a problem raises a desktop notification when the set of problems changes and every 6 hours while it stays.
- Every published image that still answered (229) was copied to the same archive once.

## Not done

- **Funding.** The indexer needs SC before the next renewal round; buying SC is the owner's (the 10-14 swap page is in
  `~/enclave-prod/sia-swap`). The watch reports the shortfall until then.
- **Other buckets.** sia-s3 also holds `jot`, `git` and `machines`; objects written in the same window may be lost too.
  Not checked.
- **One indexer is one point of failure.** sia-s3 0.2.0 (enclave-apps main, merged, never deployed) replicates across
  independently configured indexers and can recover from pinned metadata snapshots.
- The five lost images other than these two are not restored; ipns-publisher 1.0.6, kvm-box 0.9.1 and enclavedns 0.1.5
  are not run by any live deployment.
