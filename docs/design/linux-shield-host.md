# A Linux host without a confidential processor

Status (2026-12-05): **design, with stages 1 and 2 built as lab code and run on the NucBox, and stage 3 started. Nothing here is deployed. No relay admits the format,
and no machine is listed through it.** Asked for by Steven on 2026-12-04 so that the NucBox, which now boots Ubuntu,
can be listed as a host again.

## The problem

A machine is listed only on proof checked at attach. Today three kinds of proof exist: a confidential-VM report
(a server processor), an Android protected VM, and the Windows Shield host's TPM evidence, which reads Windows boot
records. A Linux machine with a consumer processor can produce none of them, so it cannot be listed
(`README.md`: "there is no ordinary-Linux host backend"; `isolation/DESIGN.md` calls the missing piece T0+).

Running the tenant's VM under an ordinary Linux install is not an answer: root on that install reads every guest's
memory, and the product has no plain tier (`PRODUCT.md`).

## The shape

The same shape as the Windows Shield host, with Linux parts:

| | Windows Shield host | Linux host (this design) |
|---|---|---|
| Layer the hardware enforces | the type-1 hypervisor under Windows | a small Linux/KVM **host image** that is the only thing the firmware boots |
| The owner's own system | Windows, the root partition | a guest VM of the host image, with the owner's disks, cards and USB passed through |
| A tenant's app | a partition per app | a KVM guest per app |
| How the relay knows the layer | TPM quote over Windows boot records | TPM quote over the firmware's boot log: Secure Boot on, firmware starts one listed image and nothing else |
| What the attach proves | a host-attested boot state, host not excluded by the attach itself | the same |

The host image is a unified kernel image: kernel, initrd and command line are sections of one signed file, and the
initrd is the whole system, which then lives in memory. Firmware measures that whole file into PCR 4 before running
it, so one digest names every byte the host layer runs and no disk partition is trusted. (The first lab build kept
the system on a dm-verity partition named by a hash in the command line; one file is simpler to place, needs no
partition, and leaves nothing for the initrd to get right.) The image has no login, no shell on
any console, no SSH, no debug interface and no way to load a module that is not in the verified root. The owner
gets their machine back as a guest: the NucBox's Ubuntu, with its five cards on the PCIe switch, becomes a VM that
owns those devices, and it can no more read a tenant's memory than a tenant can read its.

What this does not give, stated once so no page overstates it: no memory encryption, so an attacker with the
machine open on a bench is not stopped; the firmware and option ROMs are trusted as measured, not pinned; and the
host image is in every tenant's trust base, so its build must be reproducible and its digest published the way a
confidential image's measurement is.

## The attach format: `linux-tpm-host/v1`

The exchange is the Windows node's (keys, a credential the relay mints for the endorsement key and quoting key,
then the frame), with a domain of its own so neither format's quote verifies as the other.

    bound = "enclave-linux-host-bind-v1\n" || spki(44, Ed25519) || nonce(32) || sha256(statement)(32)
    quote = TPM2_Quote(qualifying data sha256(bound), SHA-256 PCRs {0, 4, 7, 8, 9, 12, 13, 14, 15})

The relay's checks (`relay/linuxhost-verify.mjs`), every one fail-closed, with no development tier:

1. The endorsement certificate chains to a pinned AMD or Intel root and names an on-die TPM.
2. The quoting key is a restricted signing key, and the credential round trip shows it lives in that TPM.
3. The quote is signed by that key, carries this exchange's challenge, and selects exactly those PCRs.
4. The firmware's boot log replays to the quoted PCRs. A PCR the log never extends must be zero in the quote, so
   anything measured behind the log's back refuses.
5. The log shows Secure Boot on.
6. PCR 4 holds exactly one boot application, and its digest is on the relay's list of images. An empty list
   refuses. A shim or boot loader in front of a listed image refuses.
7. Nothing is measured into PCR 8 (a boot loader's commands), 12 and 13 (command line, credential and extension
   additions) or 14 (shim's key list), and PCR 9 holds only the kernel's own records of the initrd and command
   line it was handed.
8. The transport key signed the transcript.
9. PCR 15 is the single extension of the host key the evidence names (stage 3, below): the firmware log never
   touches PCR 15, and an image that made no key is refused.

A pass says what the Windows node's pass says: technology `linux-tpm-host`, host not excluded, no TEE claim, scope
"host attach only". It is not yet a tier a tenant can buy; that needs stages 2 to 4.

Provisional points, to settle when the image exists: whether systemd-stub writes a PCR 12 record for an embedded
command line on the versions we ship (if it does, rule 7 learns that one record, as it learned the kernel's PCR 9
records from the NucBox's real log); and PCR 11, which is left out because the firmware log cannot replay the
extensions made after boot and PCR 4 already fixes the file.

## What was built and run (stage 1)

- `relay/linuxhost-verify.mjs`: the verifier. `test/linuxhost-verify.test.mjs`: 7 tests on synthetic TPM worlds
  (a pass, and each refusal alone).
- `linux/host/tpm-evidence.sh`: the TPM side with tpm2-tools. `linux/host/linuxhost-evidence.mjs`: the frame.
- `linux/host/lab-attach.mjs`: one whole exchange against a real TPM, with the script playing the relay.

Run against the NucBox (AMD Ryzen 9 8945HS, firmware TPM, Ubuntu 24.04, 2026-12-04):

- All 19 TPM checks passed under Linux: the endorsement certificate (fetched from AMD's service; this TPM keeps
  none in its own storage) chains to the pinned AMD root through the bundled intermediate, the credential came
  back, the quote verified, and the firmware log replayed exactly to the quoted PCRs, including the boot loader's.
- The boot policy refused the machine as it stands, on five checks: Secure Boot is off, no image is listed, and the
  log shows shim (PCR 14), GRUB's commands (PCR 8) and GRUB's files (PCR 9) between firmware and kernel.

So the hardware can carry the proof, and the verifier tells an ordinary Ubuntu boot from the boot it wants.

## What was built and run (stage 2, first half: the image in a VM)

- `linux/host/image/`: the host image as an mkosi build (Ubuntu noble): one file, about 150 MB, signed for Secure
  Boot. No getty, no emergency or rescue shell, root locked, kernel lockdown and module signature enforcement on,
  and systemd's own TPM set-up masked so nothing but the attach touches the TPM. `build.sh` builds it, signs it in
  one last step and prints the digest a relay would list (`image-digest.py`); `run-vm.sh` boots it in QEMU with
  Secure Boot on, only the lab certificate trusted, and a software TPM.
- **One source builds to one digest.** Two builds on the NucBox gave the same digest once the build-varying files
  were dropped (`mkosi.finalize`) and mkosi stopped signing: its signatures carry the signing time inside the
  measured bytes, while the one signature `build.sh` adds is outside them.
- **Signing: the Enclave Secure Boot Authority.** One certificate that every Enclave host adds to its firmware once;
  each image release is signed by a certificate issued under it, so a new release needs no firmware visit. What the
  relay trusts stays the digest, never the signer: the signature only lets the firmware start the file, and a file
  signed by a stolen key would measure differently and be refused at attach.
  The authority's key is stored nowhere (`linux/host/authority/`): each use asks the owner's Trezor for a value only
  that device computes, recomputes an RSA key from it in memory by a frozen derivation, uses it and wipes it. The
  wallet's recovery seed restores the authority and no computer holds it. It is RSA because PC firmware verifies
  little else: in the VM's firmware an image chained to a P-256 root was refused and the same chain under an RSA
  root booted, so no key a hardware wallet signs with, and no post-quantum key, can sit in the firmware's chain
  today. The limit of this arrangement: the key is in the owner's computer's memory for the seconds a signing takes.
  Each release's own key (`image/sign-release.sh`) is made in memory on the build machine, signs one file and is
  destroyed. The authority was created with the owner's Trezor on 2026-12-05: its certificate is
  `linux/host/authority/enclave-secure-boot-authority.pem`, SHA-256 of the DER
  `b9b7518bd2d3d0c26952574b984ed2946b4941f96ad1e0ad81c50b9b196ed06a`, and a second run with the device reproduced
  the same key. The image above (digest `c27d83a2...`) is signed under it and boots in the VM with only the
  authority trusted. `sign-once.sh` (a single-use self-signed signer) remains for throwaway lab images.
- `linux/host/lab-agent.mjs`: the attach exchange served from inside the image over the network.
- `lab-selftest.sh` in the image: the same exchange judged on the machine itself at boot, with no network, shown on
  the screen and recorded on the boot partition in `EFI/enclave/lab` (it does nothing unless that folder exists).
  The folder is unmeasured and untrusted: it carries a nonce the tester drew before the boot, the digests to list,
  and the endorsement certificate fetched earlier. `lab-attach.mjs --replay FRAME --expect-nonce N` judges the
  record again elsewhere. A replay shows what the TPM signed for a nonce chosen before that boot; it is not a live
  exchange and is a lab instrument only.

Built on the NucBox and booted there in a VM (2026-12-05):

- The image boots: firmware verifies the signature, the kernel reports Secure Boot and lockdown, the agent answers.
  The console shows no login prompt. One press of the power button shuts it down cleanly.
- The attach passes every boot check (23 checks) with the image's digest listed, and refuses with no digest or
  another digest listed. The digest firmware measured into PCR 4 equals the one computed from the built file.
- The one refusal left is the right one: the VM's TPM is software, and the format wants an on-die firmware TPM.
  (The lab run swaps the pinned roots for the software TPM's own lab authority; the maker check still refuses.)
- The provisional point about PCR 12 is settled for this systemd (255): the stub records nothing there for an
  embedded command line, so rule 7 stands as written. PCR 9 held only the kernel's own records.

Prepared for the NucBox itself, not yet run: the image, the authority's certificate
(`enclave-secure-boot-authority.cer`) and the self-test's inputs are in `EFI/enclave` on the Ubuntu disk's boot
partition, with a boot entry "Enclave Host" after Ubuntu's. Running it needs a
person at the machine: add the certificate to the firmware's allowed signatures, turn Secure Boot on, start the
entry. While Secure Boot is on the box's Ubuntu does not start (its kernel is unsigned), so the setting goes back
off afterwards.

What this half does not show: the image on real hardware; the owner's Ubuntu as a guest with the PCIe switch and
five cards passed through (the image carries QEMU but starts no guest, and has no driver for the box's wired
network ports or its Wi-Fi yet); and where a real host's network settings come from, which cannot be the measured
image. Build notes: mkosi 20.2 on noble must run as root, needs `bootctl` on its search path, and names a package
Ubuntu renamed (`libtss2-mu0`), so the build used a patched private copy of mkosi.

## What was built and run (stage 2, second half: the NucBox itself, 2026-12-05)

- **The owner's system as a guest** (`owner-guest.sh` in the image). The host hands the owner's NVMe disks, USB
  controllers, wireless and add-in graphics cards to one KVM guest by vfio-pci, chosen by device class, each alone
  in its IOMMU group, and the guest's firmware boots the disk the host image itself was started from. The host
  keeps the console's graphics, the wired ports and the TPM. It runs only when `EFI/enclave/owner-guest.conf`
  exists; that file is unmeasured and decides nothing a tenant depends on (memory to keep, devices to skip, restart
  instead of power-off, and a give-up timer for trying it on a machine nobody stands at). The power button shuts
  the guest down first. The host's log is left in `EFI/enclave/lab` before the guest starts and after it ends.
- **On the NucBox with Secure Boot on:** the firmware trusts the Enclave Secure Boot Authority, starts the
  authority-signed image (digest `dba7ad0f...`), and the box's Ubuntu runs as its guest from the same disk: 95 GiB,
  16 processors, both NVMe disks, wireless, four USB controllers, its own unsigned custom kernel (the guest's
  firmware checks no signatures), and the control-plane VMs nested inside it with `api.enclave.host` answering.
- **The attach passes in full:** judged from the image's own record with a nonce drawn before that boot, 24 of 24
  checks, "ADMISSIBLE as linux-host": the AMD firmware TPM, Secure Boot on, and the listed image.
- **Two things real firmware taught the verifier and the image.** This AMI firmware records the kernel a unified
  image starts as a second boot application when Secure Boot is off (OVMF never does), so an image is listed as
  `IMAGE:KERNEL` and a second application is accepted only when it is that kernel. And a USB4 controller left idle
  between hand-over and guest start went to sleep and could not be woken, so handed-over devices stay powered
  (`disable_idle_d3`).
- **Not solved: five 16 GB graphics cards behind a PCIe switch.** A stock kernel placed two of the five (the box's
  Ubuntu carries a one-line kernel fix for this), and the guest never started. The image now boots with
  `pci=realloc,noats` and shrinks a card's resizable window when the kernel cannot place it at full size; neither
  has been tried with the cards, which were unplugged for the runs above.
- **Loose ends.** The image on the box carries an older copy of the checker for its on-screen self-test and shows
  one false refusal there (the record itself passes when judged with the current one). The build is reproducible
  only while the package mirror serves the same kernel: a kernel update between two builds changed the digest, so
  a release build needs a pinned package snapshot. This firmware keeps its own boot priority and rewrites the
  boot order the system sets, so making the image the first choice is a firmware setting; a one-time "next boot"
  request is honoured. The image has no hardware watchdog, so a hung host needs a hand. The owner's Ubuntu
  defaults to a signed kernel when its boot loader runs with Secure Boot on (bare metal), so falling back to it
  does not stop at a refused kernel.

## Stage 3, started: reports for the guests a host runs (2026-12-05)

A tenant's guest needs something a verifier can check that says which image a host started for which deployment.
On SEV-SNP the processor signs that; on a Windows Shield host the hypervisor's identity key does. Here the host
image does, under a key tied to its boot:

- **The host key.** At every boot the image's host service (`hostd.mjs`) makes an Ed25519 key in memory and
  extends PCR 15 once with `sha256("enclave-linux-host-key-v1\n" || public key)`, after checking that PCR 15 was
  empty. The attach quote covers PCR 15, so an admissible attach says: the measured image, in this boot, chose
  this key. An extension cannot be undone, so nothing that runs later can make the quote name another key. If the
  key cannot be bound, the boot offers none and signs nothing; the service is never restarted.
- **The report** (`relay/linuxhost-report.mjs`, 240 bytes): the launch digest, the deployment, 64 bytes of the
  guest's own, the host key's id and a guest SVN, signed by the host key.
  `launch = sha256("enclave-linux-host-launch-v1\n" || sha256(kernel) || sha256(initrd) || sha256(command line))`.
  The host hashes the bytes it boots; the guest says nothing about itself. The deployment is the host's word at
  launch, as HOST_DATA is on SEV-SNP.
- **How a guest gets it.** A virtio serial port named `enclave.report`: 64 bytes in, one report out. Which guest
  is asking is which socket in the host service, never anything the guest sends.
- **The verifier** (`network/linuxhost-vm-app.mjs`, the counterpart of `shield-vm-app.mjs`): a document
  `linux-host-vm-v1` is accepted when its report is signed by the host key of an attach the caller authenticated
  (the key is taken from that verdict and nowhere else), lists a launch digest of the app's version at that
  entry's SVN or above, names the deployment asked about, and binds this connection's key and nonce.

The gate, "a tenant VM's report verifies under the attached host's key and under no other boot's", holds on
synthetic TPM worlds (`test/linuxhost-verify.test.mjs`, `test/linuxhost-report.test.mjs`) and in a VM rehearsal:
the image's host service recorded its key, started a small test guest (`linux/host/lab-guest`) with the host's
kernel, and `lab-guest-proof.mjs` judged the saved attach record, took the host key from it, verified the guest's
report and matched its launch digest to the three files handed over. That rehearsal's TPM was software.

**On the NucBox itself (2026-12-05, image `9d0060a7...`, Secure Boot on):** the attach judged admissible on 25 of 25
checks with the host key as PCR 15's one extension, the host service started the test guest, and
`lab-guest-proof.mjs` judged the whole chain from the box's records with a nonce, a deployment and 64 bytes drawn
before that boot: the report is signed by the host key the attach names, its launch digest is the kernel, initrd
and command line handed over, and the same report under another key is refused. So the gate holds on a real
firmware TPM, for a test guest.

**The real app path (2026-12-05).** The platform's own pieces now know this host type:

- `isolation/vmboot/front` has a third report source, `linux-host`, beside `sev-snp` and `shield`: it finds the
  virtio port the host named `enclave.report`, asks through it, and serves the document `linux-host-vm-v1`.
  `-report auto` picks it when the boot offers that port and no confidential processor's interface.
- `build_boot.py` wraps an app image for `linux-host` (the same kernel, initrd and disks as the SEV-SNP wrapper,
  without that platform's modules) and records the launch digest the host will report; `version_config.py` puts
  it in the version as an entry of `shield.launch` (the one list for every Shield host since 2026-12-08; versions
  published before that carry it in a separate `linuxHost.launch`, which is still read).
- `network/snp-vm-app.mjs` reads that section into the expectation, and the runtime identity covers it (a `/3`
  value; versions without the section keep the identity they have). `linuxhost-vm-app.mjs` judges a document
  against the expectation, as the Shield verifier does.
- The host service starts an app image with its disks read-only on the serials its init looks for, and a loopback
  port of the host forwarded to the guest's front.

Rehearsed in a VM with a small real app image (`linux/host/lab-app`: the platform's init and front, a one-page web
server as the app): the host launched it, its front chose `linux-host` by itself and got its report, the host's
probe fetched a fresh document over TLS, and `lab-guest-proof.mjs` judged attach and document together: signed by
the attached host's key, the version's listed launch at its SVN, the named deployment, the connection's own key and
the nonce; refused for another deployment, nonce, connection key or boot key. That rehearsal's TPM was software.

**On the NucBox itself (2026-12-05, host image `1672c133...`, Secure Boot on, wireless uplink):** the same app
image (root `5c6b054b...`, launch `7ecd7882...` at SVN 1) started on the real host, its front chose `linux-host`
and served, and the chain judged from the box's records with a nonce, a front nonce and a deployment drawn before
that boot: attach admissible on 25 of 25, the document signed by the host key that attach names, the version's
listed launch, the deployment, the connection's key and the nonce, the same through the agent's whole check
(`verifyLinuxHostVmProof`), and refused for another deployment, nonce, connection key or boot key.

Not built yet: the host agent that takes a lease and fetches a tenant's image from the network (the lab reads it
from the boot partition); a tenant's own network policy (the lab guest shares the host's uplink through QEMU's
address translation); QEMU for tenants run unprivileged and confined; the model volume; and the review stage 4
asks for. No catalog version lists a Linux host launch and nothing is published. The host
is not excluded: with no memory encryption, what a report proves is which image a measured host started, not that
the host cannot read it.

## The host's own network (2026-12-05)

A host must reach a relay and, later, fetch tenant images; the first images had no driver for the NucBox's wired
ports. The image now installs the distribution's full driver set and prunes what a host never uses (graphics,
sound, media, wireless, most firmware), gets its address by DHCP on any wired port, keeps its clock with
systemd-timesyncd, and runs a firewall that drops everything inbound except replies, the address machinery and
the lab agent's attach port, and forwards nothing. Its first log states addresses, routes, resolver and clock.

On the NucBox (image `8e855868...`): with a cable in a built-in port the host took an address, synchronised its
clock, and answered a **live** attach over the network, reached from the box's own Ubuntu guest on the same LAN:
admissible on 25 of 25 checks with a nonce drawn at that moment, and refused with another image listed. Every
earlier real-hardware verdict was a replay of a record made at boot.

**Wireless uplink (2026-12-05).** A network's name and key cannot live in a measured image (every host would share
them and they would be public), so they come from the boot partition, `EFI/enclave/wifi/NAME.psk` in iwd's own
format: unmeasured and untrusted, able only to choose which network the host talks through. With settings there
the host keeps the wireless card, iwd joins and systemd-networkd takes an address; one card cannot serve two
systems, so the owner's guest then gets a virtio port through QEMU's address translation instead of the card.
With none, the card is the owner's as before. On the NucBox (image `edfc97db...`) with no cable attached: the
host starts on wireless alone, the attach is admissible on 25 of 25, the owner's Ubuntu is online through the
virtual port (15 MB at 44 Mbit/s), and the control plane nested in it serves `api.enclave.host`.

Two lessons from getting there. The distribution's wireless firmware names are links into a subfolder, and the
image's pruning twice shipped one half without the other; the build now refuses either half alone, and the check
that counts is unpacking the image and resolving the exact name the driver loads. And when the uplink changed
under a running control plane (cables pulled), its tunnels took about 17 minutes to return: the edges kept the
dead sessions' ports until their own timeouts expired. That is the edges' session keep-alive, not this image.

Open: only Intel wireless firmware is carried, the attach port is a lab agent with no relay behind it, and tenant
guests have no network path yet.

## Listing and hosting: where it stands (2026-12-05)

**Listing.** A host is listed when a relay admits its attach over the tunnel. Both halves exist:

- The relay's tunnel hub admits `linux-tpm-host/v1` (mode and tier `linux-host`) when `RELAY_LINUXHOST_ATTACH` is
  set and `RELAY_LINUXHOST_IMAGES` lists the host image; the row says what was proved (the image, the boot's host
  key, Secure Boot, the omissions, host not excluded, no TEE). It is never tenant capacity or the control plane:
  every routing path that excludes the Shield host excludes it. Hub tests: `test/tunnel-linuxhost.test.mjs`.
- The host image's `agent.mjs` opens the tunnel, answers both attach rounds from the TPM and then the relay's
  requests. Rehearsed in a VM against the hub's own code (`lab-relay.mjs`): refused on the software TPM alone.
- The live relay was given this change on 2026-12-05, applied to the files it runs (it runs an older main), with
  the switch on and one image listed. An independent review of stages 2 and 3, which this document asked for
  before admission, has not happened: the owner chose to list the NucBox first. What the listing claims is small
  and stated on the row.
- **Listed, 2026-12-05 18:28Z.** With host image a91abc44 (kernel 8d00b60b) signed under the authority and
  installed, the NucBox restarted, its agent attached over the public tunnel by itself and the relay admitted it:
  `nucbox-linux` is in `https://api.enclave.host/enclaves` with mode and tier `linux-host`, attach `attestation`,
  the image as its measurement, host not excluded, no TEE, the omissions `platform-firmware-unpinned` and
  `option-roms-unpinned`, and not eligible for tenant work. The owner's Ubuntu and the control-plane VMs in it
  came back by themselves; the API answered throughout the check that followed.

**Hosting apps.** Not done, and not a small step. On every existing host type an app's traffic does not pass
through the relay's tunnel: a tenant path through `/t/<name>` is refused for a host that is not tenant capacity,
and whole-VM apps are reached at their own HTTPS origin over the Enclave network. So a Linux host hosts an app
only when all of these exist:

1. An operator key on the host (the owner's, from the boot partition), a registry entry and gas: the owner's.
   Corrected 2026-12-05 (the owner: funds are held by contracts, not by a host's key). In the image's source
   now: the owner turns hosting on by leaving `EFI/enclave/apps.conf`; on the first such boot the host makes its
   own operator key and keeps it on the boot partition; it holds no funds. The lease service registers an
   endpoint the registry does not know through the relay's paymaster route, signed by the transport key of this
   boot's attach, and never sends a registration it would pay for. Leases are app-funded when the owner's
   `leased.env` carries the lease gas settings the other hosts use. None of this has run against the relay.
   Live since 2026-12-05 20:11Z: host image d10a1876 is signed, installed and listed; hosting is on in the
   NucBox's settings; the host made its operator key (0x49e6ef02…ca1b) and left the address beside it; the live
   relay carries the operator rule, the Shield rule and the sponsorship change, lists that operator, and the
   host attaches. **It is not registered.** The paymaster sponsors each TPM once, and this machine's TPM
   (hardware id 0x86b95e8a766bd60a62c0f2a710a943f38be29c6f8558b87ebbd1e138823d4717) was sponsored before, when the
   same machine registered as the Windows Shield host; `hardwareSponsored` names that earlier operator. The
   host's own log cannot be read from outside it, so the refusal itself was not seen; the paymaster's record
   was read from the chain. The paymaster's owner can clear it with `forgetHardware(hardwareId)`; the lease
   service retries by itself, at most every thirty minutes.
   Cleared and registered the same evening: the owner sent `forgetHardware` from the governance wallet (block
   66564856), and at its next attempt the host registered `https://api.enclave.host/t/nucbox-linux` through the
   paymaster to its own key, with no funds on that key. The relay's row is owner-only with that operator. So
   the operator-signed attach, the sponsorship route and the host's own registration have now run for real.
   Found by it: the row serves deployments owned by the operator key alone, and that key is an identity that
   owns nothing. The Shield host on Windows solves this with hosting delegations from the owners it serves
   (`relay/host-delegation.mjs`); this host was written to take none. It needs them, as Shield has them.
2. The lease loop: scan the ledger, claim, renew, release, prove. Today that is `supervisor.js` for Linux hosts
   and `windows/node/host.mjs` for the Shield host; neither knows this host type.
   Written and tested as `network/linuxhost-lease-loop.mjs` (`LinuxHostLeases`) over `windows/node/chain.mjs`,
   which has nothing of Windows in it. It takes a deployment only when its options say
   `{"isolation":{"require":"linux-host-vm"}}` in so many words (an absent requirement is not consent), in
   owner-only scope unless the operator chose the market, for a version that lists a Linux host launch, and it
   gives a lease back at once when the guest does not start or ends. Tested against a stand-in ledger with the
   real claim policy; never run against the chain.
   In the image's source (no image built from it yet): `linux/host/leased.mjs`, bundled to one file and started
   by `enclave-leased.service` only when the boot partition holds `EFI/enclave/operator.key`. It reads
   `apps.conf` (gateways, scope, slots), judges its own boot by the operator's `lab/images`, waits until the
   registry names this key the operator of `https://RELAY/t/NAME`, and registers nothing by itself. The tunnel
   agent signs its attach with that key through `operator-sign.mjs`. App images and leases are held in memory.
3. The image: fetch by manifest (`rpc/snp/image-fetch.mjs` reads the same artifact names the Linux host wrapper
   writes), check the launch digest against the Linux entries of the version's `shield.launch`, start it through the host service.
   Written and tested as `network/linuxhost-app-runner.mjs` (`runLinuxHostApp`): nothing is fetched by a boot that
   cannot prove itself, nothing starts for a launch the version does not list, the host service's own digest must
   be the one checked, and a guest whose report is refused or that stays silent is stopped. Not yet in the host
   image, and not yet run against a real fetch.
4. Admission: `network/guest-probe.mjs` now takes `linuxHostVm` (the host's own attach session and policy) and
   admits the guest on its Linux host document alone. Tested.
5. The data path: the Enclave network agent (`network/privacy-agent.mjs`) on the host, with a route signed by the
   operator, and the app zone certificate for the guest's front.
   The agent now has this host type: `linuxHost: {policyFile, tpmTool, tpmDir}` in its configuration makes it
   prove its boot to itself (`LinuxHostProof`), route whole-VM apps to the loopback port their expectation names,
   and admit each on its Linux host report; it serves nothing else there. Its existing suites pass; the branch
   itself has no test of its own yet and has never run on a host. Still open: writing the agent's app entries
   from the lease loop's route files, the WireGuard binary and the agent in the host image, the certificate, and
   the relay, which today withholds routes and certificates from a host that is not tenant capacity.
   Since then, in the image's source: `network/linuxhost-app-serve.mjs` gets the guest's own key a certificate
   for its name (the SNP whole-VM manager's exchange, over a connection pinned to the key the report named) and
   builds the agent's configuration; the lease service writes it on every start and end and restarts
   `enclave-network-agent.service`, which exists only while `apps.conf` names the checkers the operator trusts.
   `prebuild.sh` makes the bundled parts (lease service, signer, network agent, its worker and ingress thread,
   and `enclave-wg`) on a machine with node and Go; `build.sh` takes them from `ENCLAVE_PREBUILT` on one without.
   Built on the NucBox with the prebuilt parts (2026-12-05): image 23b03fae, kernel 8d00b60b.
   Signed under the authority and installed on the NucBox the same day (19:32Z), with the live relay listing it
   beside a91abc44: the box restarted and is listed with the new image, its self-test admissible, the owner's
   Ubuntu and the control-plane VMs back by themselves. No operator key is on its boot partition, so the lease
   service and the network agent do not start. In a VM with a throwaway operator key it booted as before and the lease service
   started on the image's own node, read the registry over a public RPC and waited, saying the endpoint is
   registered to nobody. Not verified: a claim, a fetch, a guest started by the lease service, the operator's
   signature against a relay, and the network agent, which has never run on node 18 (what the image carries)
   or on this host type; the image's firewall has not been checked against its circuits.
6. The market's say: which deployments may run on a host that is attested but not excluded. Enclave Shield
   requires the deployment to ask for its backend; this tier needs the same kind of opt-in, and a catalog version
   that lists a Linux host launch. Both are the owner's to publish.
   Corrected the same day at the owner's direction: **this host is Enclave Shield on Linux; Shield is one tier
   across platforms.** A first version of this rule treated it as a tier of its own and demanded that a
   deployment name `linux-host-vm` in so many words; that was wrong. The rule is now the Shield host's: the
   deployment names no backend, or Shield's (`hyperv-partition-per-app`, the name on the ledger since the
   Windows host, or `linux-host-vm`), and demands no TEE. What still differs from the Windows host is narrower
   than a tier: the attach format and mode name (the evidence is a different platform's), and that it serves
   its operator alone until it has per-app evidence in the Shield marketplace. The relay's rows and the site
   still say `linux-host` where they should say Enclave Shield; that naming is not yet changed.
   The first version, for the record: the opt-in was `{"isolation":{"require":"linux-host-vm"}}`, named in so many
   words, and the host serves its operator alone. The relay half is on main, not on any relay: a registered host
   name takes its operator's signature over the name, the nonce, the transport key and the TPM (the Shield
   host's `enclave-tunnel-attach/2` message), the operator must be in `RELAY_LINUXHOST_OPERATORS` (a list of its
   own, with no wildcard), and then the row is owner-only: routes and certificates only for a deployment that
   this operator owns, that this host holds the lease of, and that asks for no other backend.
   A new host's first registration is sponsored as a Shield host's is (`relay/host-sponsor.mjs`): the paymaster
   pays it once per TPM, for the operator key its attach named, when the relay lists that operator. Hub tests cover the
   attach; the routing rule shares the Shield host's code path and has no test of its own. The image's agent does
   not sign yet, so once the name is registered on chain today's image would be refused the name.
   The old path that carried an app's TLS through the relay's tunnel is retired on main ("Application connections
   use their own hostname"), so the Enclave network agent is the only data path.

### The first lease the NucBox took: on a private copy of the chain (2026-12-05, 23:30Z to 00:00Z)

No image was signed for this. The image already installed (`d10a1876`) reads `leased.env`, so the lease service was
pointed, for one boot, at a private fork of Base (anvil on the workstation, reached through an unsaved route on the
download host that passed only `eth_*` calls) in which a test deployment existed: a version of the small lab app
(`linux/host/lab-app`) with a Linux host launch, published and funded there with impersonated accounts, owned by the
host's own operator address. The app image was served by content address from the download host. Nothing was sent to
the real chain, and the fork, the route, the files and the settings are gone again.

What the real machine did, from its own log (`EFI/enclave/lab/host-log.txt`, written at shutdown):

- it read the ledger, refused every other deployment for the stated reasons, and took the test one;
- **its first claim was refused by the ledger: "no proof key".** The host had registered without one, and the live
  ledger takes no claim from such a host. The same would have happened on the real chain. Fixed in source: the boot
  script makes `proof.key` as it makes `operator.key`, and the lease service registers again when the registry does
  not carry its proof key. For this machine that needs the paymaster's owner to clear the sponsorship once more
  (`forgetHardware`), because a machine is sponsored once;
- with a placeholder proof key set on the fork, **the claim went through, signed by the host's operator key; the
  image was fetched and checked in about 30 s; the host service started the guest with the launch digest the version
  lists**;
- **admission failed: "self-signed certificate".** The probe of a guest the host has just started went through the
  certificate check of every other local probe, but this guest's key has no certificate until the probe has returned
  it. The guest was stopped after three minutes and the lease given back, as designed. Fixed in source: this one
  probe (`localAttestedKey`, a Linux host's loopback probe only) takes nothing from the certificate; the report must
  bind the key the connection presented, as before (`test/guest-probe-local-attested-key.test.mjs`).

Not reached, so still never run on this host: the certificate request, the network agent, a renewal, a proof of time.
Also open: a claim on the real chain is the operator key's own transaction unless app-funded lease gas is configured
(`leased.env` with `lease-gas.json`, which the next image copies), and that key holds nothing.

### The second round: admitted, renewed, and the network agent did not start (2026-12-06, 00:42Z to 01:16Z)

Still no signature. The installed image cannot be changed, but `leased.env` is the lease service's environment, so for
one boot it also carried `NODE_TLS_REJECT_UNAUTHORIZED=0`: for that process the effect on the probe is the fix above
(the report still has to bind the key the connection presented). It is a test setting and was removed with the rest;
it also stops that process checking its other TLS peers, which is why it is not a way to run.

On the same private fork: the host claimed at 00:47:03Z, the guest was admitted (no release followed), and **the host
renewed the lease by itself at 01:15:29Z**, the guest having run under it for 28 minutes on the real machine and TPM.

**The network agent never started.** `enclave-network-agent.service` was restarted 112 times and stopped each time at
`node:stream does not provide an export named 'duplexPair'`: Ubuntu's Node is 18.19 and the agent needs a newer one.
Fixed in source: the image ships the official Node 22.23.5, pinned by digest (`prebuild.sh`), as `/usr/bin/node`, and
no longer installs the distribution's. An image built so (`e0f219edd63c…`) was booted in the VM rehearsal: its
services ran under that Node, the self-test judged the software TPM as before, and the boot script made
`operator.key`, `proof.key` and the operator's address. It is not signed and not installed.

Not reached: the agent's own work on this host (circuits, the route), and the certificate request.

### The whole flow rehearsed in a VM, with no signature and no gas (2026-12-06, 02:50Z to 03:25Z)

A lab build of the image (`build.sh` with `ENCLAVE_LAB_EK_ROOTS`: the same source, plus a software TPM's authority and
maker id; another image with another digest, listed by no relay) was booted in QEMU on the NucBox under Secure Boot
with a throwaway signer, against a private fork of Base and a local copy of the relay's hub and host sponsorship
(`linux/host/lab-relay-full.mjs`), both reached through unsaved routes on the download host. Owner, operator, sponsor
verifier and bundler were throwaway keys that meant something only on the fork; all are deleted.

What ran, in the order the real plan has it:

- attach under a name nobody registered; **sponsored registration through the real paymaster contract's code, with
  the proof key the image had just made**; then, after `forgetHardware` on the fork, **a second registration of the same
  operator key under a new name**, which is what the NucBox has to do (the relay sponsors no name that is registered
  already, so `nucbox-linux` can never gain a proof key that way);
- **the host attached again by itself once registered** (new), so the relay's row served the owner who had signed a
  hosting delegation, not only the operator;
- claim of that owner's deployment, image fetch, guest start, **admission by the report with the probe fix and no
  TLS setting**, "running as ..., front on 18443";
- the network agent started under Node 22 and stayed up.

Found and fixed on the way: the lease service gave the network agent one chain endpoint and the agent refuses fewer
than two independent ones (it would have stopped at once on the real box too; now the platform's list unless the
owner names two); the host did not attach again after registering, so its delegations were unknown to the relay.

What a rehearsal cannot show: the agent's circuits and the route. Run on the workstation with the box's own
directories and checkers, the agent got as far as the guard providers and was refused for the right reason: "the
request is not from an active registered host" (the rehearsal's name is registered only on the fork). Also unshown:
the live relay, which is older than main and hand-patched; a certificate (ACME is real); app-funded lease gas.
One thing the rig showed about itself: a software TPM that is stopped without a shutdown a few times locks itself
(`TPM_RC_LOCKOUT` on ActivateCredential) and the host then cannot attach until it clears. The NucBox loses power
without warning at times; whether its firmware TPM counts those is not known.

The release image built from this source is `572d56cf14f4…`; it is not signed and not installed.

### Proof of time, the certificate request and the circuits, each without the owner (2026-12-06, 05:30Z to 05:50Z)

- **Proof of time.** In the VM rehearsal the host, five minutes after its guest was admitted, signed a proof with the
  proof key it had made and sent `checkpointMany` to the proof-of-time contract on the fork (the real contract's code
  and state): accepted.
- **The certificate request.** `test/certs.test.mjs` now runs the host's own client (`certifyLinuxHostApp`) against
  the relay's real handler and a mock CA, for a row that is served owner-only and is not otherwise an eligible host:
  the name, the guest's request, the operator's signature and the installed chain agree. The guest front's side of it
  is the one the SNP whole-VM host already uses.
- **The circuits.** `test/netns/wg-e2e.sh` passes with the very `enclave-wg` binary the image carries: grants, the
  outer and inner tunnels, the control circuit, visitors reaching an enclave through an exit, the checker's nine checks.
- **The platform host policy.** Providers and the relay ask it before they serve a host. The live relay reports it
  "not activated (the admin has anchored no policy)", so a newly registered host is admitted without a further act.

Still only provable on the real network: the network agent as one process on this host, admitting the guest again
once its certificate is installed and publishing the route. That code is the SNP whole-VM host's, live on metal0, but
for the kind of proof it checks.

### The NucBox hosts its first app on the real network (2026-12-07, 06:38Z)

`https://856f02e9.app.enclave.host/` answers 200 with a ZeroSSL certificate for that name: a one-page test app
(catalog `lab-linuxhost` 0.0.2, deployment `0x856f02e9…d0e6`, owned by the governance wallet) served from a whole-VM
guest on the NucBox, listed as `nucbox` on image `572d56cf14f4…`.

How it got there, in order, each for the first time outside a rehearsal: the owner cleared the old sponsorship and
signed a hosting delegation; the host registered `nucbox` through the paymaster with the proof key it made; the owner
published the app and funded the deployment in ETH through the lease-gas reserve (policy: allowlist, the host's
operator key allowed); the host claimed through app-funded lease gas (settings copied from the workstation host),
fetched and started the guest, admitted it by its report, and brought up control circuits through real providers; the
relay issued the certificate; the agent admitted the guest again under that certificate and the name answered.

What the real run found that no rehearsal had, and where each was fixed:

- the relay's read of the registry was older than the host's re-attach after registering, so the row lost its
  delegations (relay: the claimant attach's delegations are kept and judged at promotion);
- the test app's front had been built never to ask for a certificate (app build; version 0.0.2);
- the lease service filed a guest's certificate answer under the deployment, so a new version's guest inherited "asks
  for none" for an hour (lease service; not in the installed image, cleared by a restart);
- the relay never learned the host's registry id: its agent's hello states no public URL, and the hub overwrote the
  one it could derive (relay: a registered Linux host's row carries this relay's own URL for it);
- the DNS service's fleet view took an owner-only row's served deployments for a Windows Shield host only
  (`relay/fleet.mjs`: a Linux host's owner-only row too).

The three relay-side fixes are on main and hand-patched into the live relay and DNS service (backups beside them).

Still true afterwards: the site lists only hosts the relay marks as serving the market, and this row is owner-only, so
`nucbox` is in the API's list and not on the site's; the test app's image is served by the download host, which runs
on the NucBox itself, so after a restart the first fetch fails and the host claims again 15 minutes later; the
installed image predates the certificate-memory fix.

## The tenant lane, in source and switched off (2026-12-07)

The owner's decision of 2026-12-07 is to open the NucBox to other owners. What that takes is stage 4 below, and
this is the part of it that is code. None of it is on a relay, in a host image or on the site yet.

- **The relay** (`relay/linuxhost-market.mjs`, wired in `relay/api-relay.js`; `LINUXHOST_MARKET=1`, off by
  default). A Linux host is capacity when the hub verified its attach and holds that boot's host key, its name is
  registered and its attach signed by that operator, and the host says its operator opened it. An app is served
  when its deployment is public, CPU-only, leased to that host and **names `linux-host-vm` in so many words**, its
  version is approved and lists a Linux host launch, and the relay itself got the guest's fresh document over its
  own nonce and judged the report under the attached boot's host key (`judgeLinuxHostLaunchReport`). The verdict lasts
  ten minutes and is renewed every four; a certificate is issued only for the TLS key in that report. The
  operator's own apps keep the owner rule, unchanged.
- **Why by name.** "Shield is one tier" holds for an owner choosing their own host. For a stranger's deployment
  it does not: a record that names no backend means the Shield hosts that isolate an app from their own system,
  and this host does not. So the lane never takes a default; the row says `operatorExcluded: false`,
  `protection: "measured-host"`, and the site's pill reads "operator not excluded". (Changed 2026-12-07 at the
  owner's direction: the pill reads "cpu" in Shield's colour, as the Windows host's does, and its tooltip says the
  physical operator and the host image remain trusted. The row and the by-name rule are unchanged.)
- **The host.** `scope=market` in `apps.conf` already existed; a host in that scope now takes another owner's
  deployment only when it names `linux-host-vm` (the relay routes nothing else, and a claim it cannot route would
  hold a tenant's money). The agent reports the scope, says `claimEnabled` only when opened with a slot free, and
  answers the relay's `/v1/linuxhost/app-evidence` by asking the guest on its loopback port and returning the
  document with the key that connection presented. It judges nothing.
- **The rows.** An opened host keeps `ownerOnly` in `/enclaves`, because the data-plane daemons splice a Linux
  host only by its `servesDeployments` list (`relay/fleet.mjs`); the list now carries the lane's deployments too.

Still owed before a Linux host is listed for sale, none of it done: the relay release with the switch on; a host
image with this agent, signed and installed; `scope=market` and a real offer in the NucBox's `apps.conf` (it
offers one slot of 2 vCPUs and 1 GB, taken by its own test app); gas on its operator key for claims and its
price; the site's control that writes `linux-host-vm` for a buyer who chose this host, and a site release; an app
version in the catalog that lists a Linux host launch; and stage 4's independent review, including the test that
the owner's guest cannot read a tenant guest. No GPU is offered: the cards are passed to the owner's guest.
(Superseded by the next section: the cards' shares are sold, and the cards stay with the owner's guest.)

## GPU shares, in source (2026-12-23; host side only, not deployed)

The owner's direction: rented apps use the host's cards the way every Enclave host sells them, as shares of a card,
through Shield's workers. "The GPU is never passed through to the VM, the entire design is based on shares of the
GPUs", and masking is the app's option. The cards stay with the owner's guest, which runs the workers.

- **The offer.** `apps.conf` `gpu-cards=10x16368` (each card's VRAM in MiB, a list or N x size, up to 16) and
  `gpu-price-per-sec6` (one whole card; default 28 micro-USDC a second, $0.10 an hour). The host registers that
  price (or re-prices, its operator's own transaction). Its availability reports the cards the way the Shield host on
  Windows reports its own: `gpu` stays false (it means a card inside a measured enclave), and a pooled `shielded`
  block (card count, VRAM in all, free and booked, `gpu-name`) is what the host list draws, priced by
  `askShieldedPricePerSec6`; beside it `cards`, `cardVramGb`, `gpuShareFree` (the largest share one card has left),
  `usedGpuShare`, `vramFreeGb` and `gpuPool: "shares"` (`host-capacity.mjs`). The first lease pass after a boot waits
  (up to 15 minutes) until the first gateway answers, since the host's own gateway comes up in the owner's system.
- **Booking.** A deployment's `gpuMilli` is thousandths of ONE card. The lease loop puts it on the fullest card it
  still fits on, so whole cards stay free for whole-card asks; the claim policy reads the same figures before any
  gas; a start that fails holds no share; `{"gpu":{"optional":true}}` runs on cores when none is free
  (`network/linuxhost-lease-loop.mjs`). The relay's tenant lane now routes deployments of up to one card.
- **The route.** The runner leaves `gpu-share` ("CARD MILLI VRAM_MIB") beside the guest's files; hostd gives that
  guest a vsock device of its own and a line in the share switch's table. The switch (`vsockrelay -share
  vsock:9720=/run/enclave/gpu-shares`, one per host, its own user id) accepts on port 9720 only from a CID the table
  lists once, re-reading the table for every connection, and dials the owner's system (CID 3) on 9730+CARD. Owner
  launches may not use 9720 or 9730-9745, and nothing uses 9501/9502.
- **The workers.** `linux/host/owner-gpu-workers.sh start` in the owner's system: one Shield worker per card on
  127.0.0.1:19730+N and a forwarder (local-forward, `-cid 2`: only the host) from vsock 9730+N.

**Not done, and needed before any rented app uses a share.** No leased guest image reaches a worker yet: the per-app
guest's Shield broker that dials a host port is built only for local runs (`shieldbroker-local`, `-tags=localrun`),
and the front on a Linux host refuses every non-zero deployment. A lease build of that broker (dialing CID 2 port
9720, its budget from the measured image) and a release path for leased guests on this tier are the guest side. The
VRAM a guest may hold is bounded by its own measured budget and by each worker's card budget, not per guest by the
worker. Masking off for rented apps exists nowhere yet (it is a local-run feature on every tier).

## The host's compute figure, in source (2026-12-07)

The opened NucBox's row read "— gflops": `host-capacity.mjs` stated no compute figure because nothing measured one.
The lease service now measures one at start (`leased.mjs` `measureHostCompute`), before it offers anything: the
fleet's `flops-probe` (`metal/compute-measure.mjs`, the probe pinned by its digest) under wasmtime, one copy for every
vCPU the host offers (slots x cpus) at once, or one per CPU of the machine when the offer is larger. The capacity
record carries the result and `/availability` states `nodeGflops`, `cpuGflopsFree` (the unleased slots' share) and
`computeMeasure`, the fields the host list already reads. A measurement that cannot run leaves the row as it was: no
figure, never the 62.5-per-vCPU convention.

What the figure is and is not: it is measured on the host, beside whatever the owner's guest and the apps are doing
at that moment, and not inside a tenant guest; it is taken once a boot. The default price still uses the convention,
on purpose: a re-price is the operator's own transaction, and a figure that moves with each boot must not move it.

The image gains two files, so it is another image with another digest: the official wasmtime v51.0.0 for x86_64
Linux, pinned by digest in `prebuild.sh`, as `/usr/bin/wasmtime`, and `flops-probe.wasm` beside the lease service.

Checked before release: the unit tests; the bundled lease service (`image/bundle.mjs`) measuring on a development
machine; and a lab build of the image (`ff712356…`) booted in the VM rehearsal on the NucBox, where the lease service
logged "compute measured: 157.5 GFLOPS for 4 copies, 39.4 each" under the image's own wasmtime.

**Live, 2026-12-08 05:33Z.** Image `2d58bec10320b815d7b8344931d169631ea867f121fce2d53e85c7432f7c3f76` (kernel
`8d00b60b…`, unchanged) is signed under the authority, on the live relay's list and installed on the NucBox, with
65c38fbe kept as the previous image. After the restart the row says `nodeGflops: 364.6`, `cpuGflopsFree: 364.6` and
`computeMeasure: {source: "measured", gflops: 364.6, perVcpu: 30.4, copies: 12}`, and https://enclave.host/host reads
"$0.04/hr for 48 GB / 365 gflops of CPU" with no site release. The record is `ops/linuxhost-gflops-image-20261207/`.
Not looked at: the second measurement ten minutes after start, and the figure with the owner's system busy.

## Stages

1. **Attach evidence and verifier.** Done as lab code (above).
2. **The host image.** A reproducible build of the unified image and its verified root: KVM, QEMU, the node agent,
   the TPM tool, nothing else. Signed with a key enrolled in the machine's Secure Boot database. The owner's
   system starts as a guest with its devices passed through (the NucBox needs the PCIe switch and all five cards
   to pass through as one group, and the kernel fix its Ubuntu already carries for laying out that switch). Gate:
   the image boots the NucBox, the lab attach passes with the image's digest and no other, and the owner's Ubuntu
   runs its GPU work as a guest.
3. **Per-app evidence.** Each tenant guest needs a report a verifier can check, signed by a key the host image
   makes at boot and binds into the attach (the role the Windows hypervisor's identity key plays). Gate: a tenant
   VM's report verifies under the attached host's key and under no other boot's. Started (above): the gate holds
   in tests, in a VM rehearsal and on the NucBox's own TPM for a test guest; the app image's front, the catalog
   format and real tenant launch are not built.
4. **Admission.** The format in `relay/tunnel.js` behind its own switch, off by default; a published image list;
   the market policy and the site's badge; an independent review of stages 2 and 3, including a test that the
   owner's guest cannot read a tenant guest. Only then is a Linux host listed.

## What happens to the NucBox meanwhile

It is not a host. The relay and storage VMs run on its Ubuntu under KVM (`relay/kvm/`), which keeps
`api.enclave.host` up; that is the control plane and makes no claim about the machine. Booting its Windows install
(with Secure Boot turned back on) remains the only way to list it today.
