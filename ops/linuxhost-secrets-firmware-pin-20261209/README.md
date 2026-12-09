# Secrets for whole-VM guests on a Linux Shield host, and the per-host firmware pin (2026-12-09 14:49Z to 17:33Z)

The owner's words: "Yes, build option 2 with the firmware pin", then "Yes, roll it out", then "fix the lease renewals".
Verified by the owner at the end: "Yes, it works" (KVM Box sign-in with `KVMBOX_OWNER_PASSWORD` from Secrets).

## What this gives, and what it does not

A deployment's Secrets now reach its whole-VM guest on a Linux Shield host. The guest asks the relay itself through its
front (`isolation/vmboot/front/secrets.go`, loopback `127.0.0.1:9447/secrets`), and the relay seals the values to a key
that exists only in that guest. The relay releases only if all of these hold: the deployment is leased to an attached
Linux host whose firmware is pinned (option ROMs included); the owner chose this tier (named `linux-host-vm`, or the host
serves that owner); the version is approved, whole-VM and lists this launch; and the host-signed report binds this
challenge and seal key. Source: `relay/linuxhost-secrets.mjs`.

The firmware pin (`relay/linuxhost-firmware-pin.mjs`) records each host's PCR 0 (platform firmware) and PCR 2 (option
ROMs) at its first attach, keyed by its TPM's EK certificate. A later change refuses that host's attach until this
relay's operator removes its entry from the pin file. That closes the software route below the measured image. It is
not memory encryption: a Linux Shield host still does not exclude its operator from guest memory against hardware attacks.

## Source on main

- `c9bd1b552` firmware pin, `988d51b4a` release lane, `85afab03f` guest front (pushed earlier today).
- `d0f3d37b8`: two wiring faults found live. The release looked for the lease holder among the hub's own rows
  (`tunnel:<name>`), but a claim records the registry endpoint id, which only the relay's live rows carry. It also read
  the version's config through `catalogReader`, which returns none, instead of `versionConfigReader`. The earlier tests
  used stand-ins shaped as assumed; they now use the shapes the relay passes.
- `b267de065`: a lease-gas read that a provider refuses for its rate limit (429, -32005) is asked again (all reads are
  bound to one block hash), and a quorum read settles once a strict majority agrees (others get 250 ms to join). Down
  providers and timeouts are not retried. Against public providers, a set with one throttling member passed the
  authority check 8 of 25 times before and 23 of 25 after. This is NOT deployed to any lease relay or host image yet.
- enclave-apps `84e9e58` (sign-in origin) and `0dd95f9` (the owner password from Secrets, refreshed every 5 minutes;
  a change signs everyone out; the build password stays where no Secrets are released).

## Relay (the control VM on the NucBox)

- 14:49:46Z: `linuxhost-verify.mjs`, `tunnel.js`, `api-relay.js` (these three patched with only these commits' hunks,
  because the live files are backported variants), `secrets.js` (live equalled main's previous), and the new
  `linuxhost-secrets.mjs` and `linuxhost-firmware-pin.mjs`. Added to `linuxhost.conf`:
  `RELAY_LINUXHOST_FIRMWARE_PINS=/var/lib/enclave-relay/linuxhost-firmware-pins.json` and `LINUXHOST_SECRETS=1`.
  Backup `/opt/nan-relay/.bak-linuxhost-20261205/secrets-firmware-pin-20261209/`. 14:49:57Z nucbox pinned (PCR 0 711c1943…).
- 14:57:11Z image b9e2b855 listed (backup `linuxhost.conf.before-b9e2b855`); 16:43:19Z image 3c8322c4 listed
  (`linuxhost.conf.before-3c8322c4`); ten images listed.
- 17:26:52Z and 17:31:48Z: `d0f3d37b8` applied (backups `secrets-live-rows-20261209/`, `secrets-config-reader-20261209/`).
- Every restart was gated on no waiting prediction in the previous ten minutes, with automatic rollback.
- Live hashes after: linuxhost-verify ed5bdf00…, tunnel a26d9bf1…, api-relay b615bcea…, secrets 163b32ae…,
  linuxhost-secrets b62e2eb3…, linuxhost-firmware-pin e0cf9d19….
- Pin file now: nucbox (EK 86b95e8a…) PCR 0 711c1943…, PCR 2 9629d2ab… (pinned 15:09:01Z).

## Host images on the NucBox

Source: branch `hostimage/3c8322c4-option-roms` (`ecdb503e3`): the 44f6eef9 source (`3b76531a1`) plus the image side
of `c9bd1b552` (`tpm-evidence.sh` quotes PCR 2, `linuxhost-evidence.mjs` states it, and the self-test verifier accepts
it). Built on the NucBox; the same 212 packages and kernel as 44f6eef9.

- b9e2b855… (out-next13), signed 15:04Z, attached 15:09Z with option ROMs pinned. **Faulty**: built with the previous
  image's prebuilt bundles, whose own copies of the verifier (`leased.bundle.mjs`, `privacy-agent.mjs`) refused the new
  quote. The host's lease service stopped at every start ("this host's own boot is not admissible"), so KVM Box
  (0xf9bb979a) and 0x856f02e9 lapsed at 15:29Z and 15:24Z.
- 3c8322c4b610344636832c9016f70d5dd0b6aa22a968c19c7e028845f4f35ddc:8d00b60b… (out-next14): prebuild.sh rerun; only those
  two bundles changed, only by the verifier. Signed 16:50Z (one Trezor confirmation), attached 16:55Z, row omissions [].
  Its lease service runs: KVM Box claimed 17:09Z, started 17:22Z (the 600 MB fetch took 13 minutes), certificate 17:24Z.
  By 17:40Z both apps on the NucBox (0xf9bb979a and 0x856f02e9) were running and renewing, and 856f02e9 answers 200.
- Diagnosis path for next time: the owner guest reads the host's journal at `http://10.0.2.2:7412/log`.

## KVM Box 0.10.3 (deployment 0xf9bb979a)

Root 57e336ad…, launch 17096f41… at SVN 1 (kernel and initrd as 0.10.2), manifest bafkreiays76j…, on
`get.enclave.host/windows/lab-linuxhost/`. Rehearsed locally first. Owner transactions: publishVersion (index 6)
0x46af6542… (block 68201596), setAppRef 0x3574f8a2… (block 68202500).
17:33Z the relay released 2 values to its guest; the sign-in page then asks for `KVMBOX_OWNER_PASSWORD`, and the owner
signed in with it.

## The eu-central lease relay (134.209.248.172)

Not changed in source. While chasing a wrong lead (the RPC quorum), one provider was swapped for nodies and swapped
back when nodies measured worse; `relay.env.before-nodies-20261209` is the backup. The restart showed the relay could
not start: its key held 0.000235 ETH, over its 0.0002 ETH float cap (it had only warned while running), so
`LEASE_RELAY_MAX_FLOAT_ETH` is now 0.0003. It was down about three minutes around 16:10Z.

## Not done

- `b267de065` is not in a host image yet (the host's own lease-gas checks); it is live on the lease relay (below).
- The relay still logs "network-routes publication refused: no fresh agreeing chain quorum" about 1,000 times an hour
  (all day, before this work).
- The owner will rotate the KVM Box password, which was shared in the session.

## The lease retry on the eu-central lease relay (17:50Z)

The owner's words: "deploy the lease retry fix to the relays".

- Artifact `lease-relay.mjs` 7e0f6acf43a74af5afef104e0242db6d2ac5155f9b56bc6ea477f3a771cfe782 (333,450 bytes), check
  `lease-relay-check.mjs` fe81d158…, manifest 2a1b5f7b…. Built with `scripts/build-lease-relay-release.mjs` twice, same bytes.
- Built from the installed release's own source, not from main: main's build would also have shipped eight other changed
  modules (chain authority, lease journal, …) that the relay does not run. The installed release 94f4ebdf… is not
  reproducible from any branch; the tree `wo/work/linux-lease-activation/tree` (a Codex workspace) matches all 447 of its
  inputs and rebuilt 94f4ebdf byte for byte. `b267de065` was applied by hand to that tree's older
  `network/` and `client/lease-executor-authority.mjs` (same `request`/`agree`/`transientRpcError` as main). The new
  manifest differs from 94f4ebdf's only in those two files. A copy of the three files and the patch is kept on the
  workstation at `~/.cache/enclave-lease-relay-releases/7e0f6acf…/`.
- Tests on that tree: `test/lease-rpc-retry.test.mjs` 7/7; its lease tests 99 of 100. The one failure is the
  installed-artifact memory margin (peak 100–109 MiB against that tree's 192M template, which wants twice the peak); it
  fails the same with and without the fix (main's template is 224M for that reason). The relay's own unit stays
  MemoryMax=192M; it used 48 MB after the switch.
- Rollout: the release directory installed under `/opt/enclave-lease-relay/releases/7e0f6acf…/` (root, read-only) on
  eu-central and us-west. On eu-central, with no send in flight (`relay-send.json` was `{}`), `current` now points at it and
  `LEASE_RELAY_ARTIFACT_SHA256` names it (backup `relay.env.before-7e0f6acf`). Restarted 17:50:14Z: "configuration ok",
  "serving", `/v1/info` locally and through https, an empty `POST /v1/lease` answers 400.
- 17:50–18:08Z three leases landed through it; afterwards KVM Box 0xf9bb979a (to 18:39Z), 0x856f02e9 (to 18:22Z) and
  metal0's 0x38f368d6 and 0xc13d4b6a were running with renewed leases.
- us-west: staged only. Its service was and stays stopped, and its `current` still points at 94f4ebdf.
- Rollback on eu-central: point `current` back at `releases/94f4ebdf…`, restore `relay.env.before-7e0f6acf` (or set
  `LEASE_RELAY_ARTIFACT_SHA256` to 94f4ebdf…), restart.

## KVM Box 0.10.4: a Moonlight pairing page (2026-12-09 19:05Z)

The owner could not connect Moonlight. Every GameStream port answered through both edges (TCP 47984, 47989, 48010,
UDP 47998-48000) and Sunshine was free, but the whole-VM image had no place to enter the PIN Moonlight shows, so
pairing could not finish. enclave-apps `458645d` adds `/moonlight` (signed in): it names the host to add, takes the PIN
in a plain form, and says why a pairing did not happen. The sign-in page links to it.

- Image root 3261dab8…, launch db85cc5e… at SVN 1 (kernel and initrd as 0.10.3), manifest bafkreie7opir…; rehearsed.
- Owner transactions: publishVersion (index 7) 0x959123c7… (block 68259969), setAppRef 0xb3ec7283… (block 68261074).
- 19:05Z live; the relay released the guest's Secrets again. Pairing and a stream are not yet tried by the owner, and a
  stream's UDP may meet the question of which of the two edges the name resolves to.

## KVM Box 0.10.5: a home screen after sign-in (2026-12-09 21:06Z)

The owner asked for a way into the pairing page from the desktop flow. enclave-apps `2d3755b` (not yet pushed when
this was written): signing in now lands on `/`, which offers the desktop (noVNC, unchanged), Moonlight pairing and
sign-out; a desktop link still returns to the desktop. Root 7266c5c7…, launch 5b5d8f9b… at SVN 1 (kernel and initrd as
0.10.4), manifest bafkreiewdt2j…, rehearsed. Owner transactions: publishVersion (index 8) 0x53e275be… (block 68285910),
setAppRef 0x8069bf65… (block 68286002).

The switch stalled on the NucBox: at 20:19:47Z the lease service released 0.10.4 (the version changed), but its
ledger pass, which claims and starts deployments, stopped running after 20:12Z (it logs a round every 15-16 minutes;
the 20:27Z round never came), while renewals kept landing. The cause is not known: the host's journal shows nothing
from that pass. With the owner's approval the machine was restarted through its owner guest at 20:32Z
(after_guest=reboot). The lease service claimed at 20:35Z; the first image fetch after boot failed as usual, the second
claim at 20:50Z started the guest at 21:04:47Z, certificate 21:06:05Z, and the relay released its Secrets again.

Open: why the ledger pass hung. `network/linuxhost-lease-loop.mjs` tick() holds a busy flag across chain and catalog
reads with no overall bound, so one read that never settles stops every later pass.
