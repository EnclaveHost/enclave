# Site release r12: a whole-VM app on a Linux Shield host keeps its address in the dashboard

The owner's words, with a screenshot of the dashboard reading "no app address" for KVM Box 0.10.0: "it shows no app
address in the dashboard?", then "Fix the dashboard rule and release the site".

Source change: main `4d0adadc4`, one site file, `site/components/deployments/deployments.js`, and the test
`test/dashboard-whole-vm-address.test.mjs`. The r12 source is the r11 source (`ops/linux-shield-pill-site-r11/`) with
the same replacement made in its copy of that file (live-source pin `44438041…`, was `b18d26e2…`). Built by `build.mjs`
as an additive composite on the live r11 tree.

- CID `bafybeicwd3wbpzmo65zcntnrocspxfqffv7cik724yrop2etcycs4bqhim`, base r11
  `bafybeigwaamlj77ht3gx2kmbcddri4ccunzpt5a76yebxi5fgygu3esyey`; 2,132 files, 81 added, only `js/boot.js` replaced,
  the other 2,051 byte-identical. The rule is in `js/chunks/chunk-JE5PBXK7.js`.
- Activated 2026-12-09 on us-west, ca-east, ap-southeast and eu-central with `run-activate.py`: each edge
  `apex-switched`, 2,132 files verified on the edge, 87 files verified over HTTPS; the r11 tree is kept on every edge.
  Evidence in `activation/`.
- Afterwards https://enclave.host/js/boot.js names `boot-dashboard-shield-address-r12.js` on repeated requests.

Why: the rule that a whole-VM row has no address unless its version declares `endpoints.web` came from SEV-SNP hosts,
where only such a version asks its host for a public certificate. A Linux Shield host gets every whole-VM guest a
certificate for `<label>.app.enclave.host` and routes the name to it, so KVM Box 0.10.0 answered at
https://f9bb979a.app.enclave.host while its row said "no app address · an API served on the VM's own attested
certificate". A version that lists a Linux Shield launch (an entry of `shield.launch` with a `launchDigest`, or the
older `linuxHost` section) now keeps its address and Open link.

Known: the rule reads the version, not where the row runs. A version that lists both an SEV-SNP measurement and a
Linux Shield launch, declares no `endpoints.web` and runs on an SEV-SNP host would show an address that does not
resolve. No such version exists today.

Not checked in a browser: the dashboard row itself, which lists a connected wallet's deployments. r12 is the base for
the next site release.
