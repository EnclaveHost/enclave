// A deployment's secrets, released to its whole-VM guest on a Linux Shield host (docs/design/linux-shield-host.md).
//
// The guest asks for them itself, through its platform front (isolation/vmboot/front), in two steps:
//   POST /v1/secrets/linuxhost-challenge {id}                         -> {challenge, expiresAt}   one use, 120 s
//   POST /v1/secrets/linuxhost-release {id, challenge, sealKey, report}
//     report  the 240-byte report its host signs for it (relay/linuxhost-report.mjs) over
//             data = linuxHostReleaseData(id, challenge, sealKey): a binding with a domain of its own, so the guest's
//             public attestation endpoint, which signs linuxHostVmUserData over any caller's nonce, is never an oracle
//     -> {id, sealed, sig, keyId}   sealed to sealKey (relay/secrets-release.mjs sealRelease, the challenge as its salt)
//                                   and signed with the relay's release key, the same seal and signature the SNP and
//                                   Shield releases use, so a guest opens and verifies it with the same code
//
// What the relay checks before a byte of a secret is read: the challenge is the one it issued for this deployment and
// unused; the deployment (re-read through agreeing RPCs) is active and leased to a Linux host this relay holds attached;
// that host's firmware is pinned, option ROMs included (relay/linuxhost-firmware-pin.mjs); the deployment chose this
// tier, either by naming linux-host-vm or because its owner is one the host serves as its own (the operator, or an owner
// whose hosting delegation it holds); the catalog version is approved and lists a Linux host launch; and the report is
// signed by the host key of the attach this relay authenticated, names this deployment, a listed launch at its SVN or
// above, and binds this challenge and seal key.
//
// What this does NOT give: host exclusion. A Linux Shield host has no memory encryption, so whoever can run code below
// its measured image, or read its RAM, can read what is released here. The pin closes the software way below the image
// (reflashed firmware or option ROMs); hardware attacks remain. A deployment lands on such a host only by its owner's
// choice, which is what this release relies on.
import { randomBytes, createHash } from "node:crypto";
import { CATALOG_REF_RE, versionRefusal } from "./measurement-predict.mjs";
import { verifyLinuxHostReport, versionLinuxHostLaunch, LINUXHOST_REPORT_BYTES } from "./linuxhost-report.mjs";
import { linuxHostMarketRefusal } from "./linuxhost-market.mjs";
import { releaseConfig, sealRelease, signResponse, keyIdOf, ed25519RawPublic } from "./secrets-release.mjs";

export const LINUXHOST_RELEASE_DOMAIN = Buffer.from("enclave-secrets-release-linuxhost-v1\n");
const CHALLENGE_TTL_MS = 120_000, MAX_CHALLENGES = 2000, MAX_PLAINTEXT = 40_000;
const sha256 = (...p) => { const h = createHash("sha256"); for (const x of p) h.update(x); return h.digest(); };
const err = (message, status = 403) => Object.assign(new Error(message), { status });
const ID = /^0x[0-9a-f]{64}$/;

/** The 64 bytes a guest asks its host to sign for a release: the binding, then the domain's own digest. */
export function linuxHostReleaseData({ id, challenge, sealKey }) {
  if (!ID.test(String(id))) throw new Error("id must be a bytes32 deployment id");
  if (!Buffer.isBuffer(challenge) || challenge.length !== 32 || !Buffer.isBuffer(sealKey) || sealKey.length !== 32) throw new Error("challenge(32), sealKey(32)");
  return Buffer.concat([sha256(LINUXHOST_RELEASE_DOMAIN, Buffer.from(String(id).slice(2), "hex"), challenge, sealKey), sha256(LINUXHOST_RELEASE_DOMAIN)]);
}

/**
 * hub: the tunnel hub (info(name)); rows(): the relay's live rows, whose id is the registry endpoint id a claim records as
 * the deployment's runner (the hub's own rows say "tunnel:<name>", so they are only a fallback for tests); confirmRow(id):
 * the deployment through agreeing RPCs; readConfig(appId, index) -> {config}: the version's config through agreeing RPCs
 * (measurement-predict.mjs versionConfigReader; catalogReader states no config); readCatalog(appId, index)
 * -> {app, version}; servesOwner(row, owner): the host serves that owner as its own now; custodyStateFor(id) / custodyRefusal(row):
 * the custody gates; enabled: off unless the relay's operator sets it.
 */
export function createLinuxHostSecretRelease({ hub, rows = () => hub.origins(), confirmRow, readCatalog, readConfig = null, servesOwner = () => false, custodyStateFor = null, custodyRefusal = async () => null,
  signingKey = () => releaseConfig().signingKey, enabled = false, now = Date.now, log = console.log } = {}) {
  const challenges = new Map();   // challenge (base64) -> { id, exp }
  const sweep = () => { const t = now(); for (const [k, c] of challenges) if (c.exp <= t) challenges.delete(k); };
  const hostKeyOf = (t) => { const k = t && t.linuxHost && t.linuxHost.boot && t.linuxHost.boot.hostKey; return /^[0-9a-f]{64}$/.test(String(k || "")) ? String(k) : null; };

  function challenge(b) {
    if (!enabled) throw err("Release to Linux Shield guests is not enabled on this relay", 503);
    const id = String(b && b.id || "").toLowerCase();
    if (!ID.test(id)) throw err("id must be a bytes32 deployment id", 422);
    sweep();
    if (challenges.size >= MAX_CHALLENGES) throw err("Too many outstanding challenges; retry shortly", 503);
    const c = randomBytes(32), exp = now() + CHALLENGE_TTL_MS;
    challenges.set(c.toString("base64"), { id, exp });
    return { challenge: c.toString("base64"), expiresAt: Math.floor(exp / 1000) };
  }

  /** read(id) -> {env, rev}: the stored values, read only after every check below has passed. */
  async function release(b, read) {
    if (!enabled) throw err("Release to Linux Shield guests is not enabled on this relay", 503);
    const key = signingKey(); if (!key) throw err("the release signing key is unavailable", 503);
    const id = String(b && b.id || "").toLowerCase();
    if (!ID.test(id)) throw err("id must be a bytes32 deployment id", 422);
    let ch, sealKey, report;
    try {
      ch = Buffer.from(String(b.challenge || ""), "base64"); sealKey = Buffer.from(String(b.sealKey || ""), "base64"); report = Buffer.from(String(b.report || ""), "base64");
    } catch { throw err("challenge, sealKey and report are base64", 422); }
    if (ch.length !== 32 || sealKey.length !== 32 || report.length !== LINUXHOST_REPORT_BYTES) throw err("challenge(32), sealKey(32) and a 240-byte report are required", 422);
    // the challenge: issued here, for this deployment, unexpired; consumed now whatever the verdict
    const c = challenges.get(ch.toString("base64")); challenges.delete(ch.toString("base64"));
    if (!c || c.id !== id || c.exp <= now()) throw err("unknown, expired or used challenge, or one issued for another deployment");

    // the deployment and the host it is leased to
    const d = await confirmRow(id);
    if (!d || d.active !== true) throw err("the deployment is not active");
    if (Number(d.leaseUntil) * 1000 <= now()) throw err("the deployment holds no live lease");
    const runner = String(d.runner || "").toLowerCase();
    const row = (rows() || []).find((r) => r && r.mode === "linux-host" && r.name && String(r.id || "").toLowerCase() === runner);
    if (!row) throw err("the deployment is not leased to a Linux Shield host attached to this relay");
    const t = hub.info(row.name), hostKey = hostKeyOf(t);
    if (!t || t.mode !== "linux-host" || !hostKey) throw err("the lease holder's attach states no host key");
    const fw = t.linuxHost && t.linuxHost.firmware;
    if (!fw || fw.optionRoms !== true) throw err("the lease holder's firmware is not pinned (platform firmware and option ROMs): no secret is released to it");
    // the owner's choice of this tier
    const consent = !linuxHostMarketRefusal(d) || servesOwner(row, String(d.owner || "").toLowerCase());
    if (!consent) throw err("the deployment did not choose a Linux Shield host: it names no linux-host-vm, and the host does not serve its owner");
    // sessions custody and secret custody: what the owner moved elsewhere is never released from here
    const held = await custodyRefusal(d); if (held) throw err(held);
    if (typeof custodyStateFor === "function") {
      let custody; try { custody = await custodyStateFor(id); } catch (e) { throw err(`the deployment's custody state could not be confirmed (${String(e.message).split("\n")[0].slice(0, 160)}); retry shortly`, 503); }
      if (custody && !custody.cleared) throw err("the deployment's secrets are held by custodians and are not released on this tier");
    }
    // the version's launches
    const ref = CATALOG_REF_RE.exec(String(d.appRef || ""));
    if (!ref) throw err("the deployment names no catalog version");
    const cat = await readCatalog(ref[1].toLowerCase(), Number(ref[2]));
    const refusal = versionRefusal(cat && cat.app, cat && cat.version, false); if (refusal) throw err(refusal);
    let configText = cat.version.config;
    if (readConfig) { try { configText = (await readConfig(ref[1].toLowerCase(), Number(ref[2]))).config; } catch (e) { throw err(`the version's config could not be read (${String(e.message).split("\n")[0].slice(0, 160)}); retry shortly`, 503); } }
    let cfg; try { cfg = JSON.parse(String(configText ?? "")); } catch { cfg = null; }
    if (!cfg || cfg.runtime !== "sev-snp-vm") throw err("the version is not a whole-VM app");
    let launch; try { launch = versionLinuxHostLaunch(cfg); } catch (e) { throw err(e.message); }
    if (!launch) throw err("the version lists no Enclave Shield launch for a Linux host");

    // the report: the attached boot's host key, this deployment, a listed launch, this challenge and seal key
    const r = verifyLinuxHostReport(report, Buffer.from(hostKey, "hex"));
    if (!r.ok) throw err(`the report is refused: ${r.reason}`);
    if ("0x" + r.deployment !== id) throw err("the report is for another deployment");
    const entry = launch.find((e) => e.launchDigest === r.launch);
    if (!entry) throw err("the guest's launch is not one the version lists");
    if (!(r.guestSvn >= entry.guestSvn)) throw err("the guest's SVN is below the version's");
    if (!r.data.equals(linuxHostReleaseData({ id, challenge: ch, sealKey }))) throw err("the report does not bind this release (deployment, challenge and seal key)");
    // the same host, still holding the lease, after the reads above
    const again = hub.info(row.name), current = await confirmRow(id);
    if (!again || again.keyFp !== t.keyFp || hostKeyOf(again) !== hostKey) throw err("the host attached again during the release", 503);
    if (String(current.runner || "").toLowerCase() !== runner || Number(current.leaseUntil) * 1000 <= now() || current.appRef !== d.appRef) throw err("the deployment changed during the release", 503);

    const { env, rev } = read(id);   // no secret is read before this line
    const plaintext = Buffer.from(JSON.stringify({ id, config: null, secrets: env || {}, issuedAt: new Date(now()).toISOString() }));
    if (plaintext.length > MAX_PLAINTEXT) { plaintext.fill(0); throw err("the secrets exceed the release bound", 422); }
    let sealed; try { sealed = sealRelease({ id, ticket: ch, sealKey, plaintext }); } finally { plaintext.fill(0); }
    const sig = signResponse(key, { id, ticket: ch, sealKey, sealed });
    log(`[linuxhost-secrets] ${id.slice(0, 10)}: released ${Object.keys(env || {}).length} value(s) (rev ${rev}) to its guest on ${row.name} (launch ${r.launch.slice(0, 12)}, SVN ${r.guestSvn})`);
    return { id, sealed: sealed.toString("base64"), sig: sig.toString("base64"), keyId: keyIdOf(ed25519RawPublic(key)) };
  }
  return { enabled: enabled === true, challenge, release };
}
