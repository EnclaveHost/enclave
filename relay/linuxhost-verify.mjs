// relay/linuxhost-verify.mjs — the attach evidence of a Linux host without a confidential processor, format
// "linux-tpm-host/v1". The design is docs/design/linux-shield-host.md. NOT WIRED INTO THE RELAY: no attach path calls
// this, no relay admits the format, and nothing here is a deployed capability. It is stage 1 of that design.
//
// What a pass proves, and all it proves: the tunnel transport key is held by a process on a machine whose genuine
// on-die TPM measured, in this boot and for this relay's nonce, firmware with Secure Boot on handing control DIRECTLY
// to one boot image whose digest is on the relay's list. As with "windows-hv-node/v1" (relay/hvnode-verify.mjs) the
// node IS the host: nothing here excludes the host and there is no TEE claim. Whether the host's operator is kept out
// of tenant memory is a property of the listed image (no login, no debug, verified root), which is why the list is
// the whole of the policy and an empty list refuses.
//
//   EK cert  --chains to-->  pinned AMD/Intel root                        (1) genuine on-die TPM
//   credential round trip (minted by the relay for EK + AK name)          (2, 3) the quoting key lives in THAT TPM
//   quote(sha256(bound), SHA-256 PCRs {0,4,7,8,9,12,13,14}) by that key   (4) the log is what the TPM measured
//   log --replays to--> quoted PCRs 4,7,8,9,12,13,14                      (5) Secure Boot on; PCR 4 holds exactly one
//        boot application, a listed image; nothing on PCR 8, 12, 13, 14 and no boot loader file on PCR 9 (no shim,
//        no boot loader, no command line or initrd additions)
//   Ed25519(transportKey) over bound                                       (8) possession of the key the quote names
//   bound = "enclave-linux-host-bind-v1\n" || spki(44) || nonce(32) || sha256(statementBytes)(32)
//
// The boot image is a unified kernel image: kernel, initrd and command line (which carries the root filesystem's
// verity hash) are sections of one PE file, and firmware measures that whole file into PCR 4 before running it. So one
// digest names everything the host runs. PCR 11 (systemd-stub and later user-space extensions) is not quoted: the
// firmware log cannot replay it, and it adds nothing PCR 4 does not already fix.
//
// There is no development tier and no relaxation. PCR 0 (platform firmware) is quoted and recorded, and an image that
// also quotes PCR 2 (option ROMs: code on add-in cards the firmware runs) has that recorded too. This verifier pins
// neither ("platform-firmware-unpinned", "option-roms-unpinned"): a relay pins them per host, at the host's first admitted
// attach (relay/linuxhost-firmware-pin.mjs), so a reflashed BIOS or card ROM refuses that host's next attach.
import { createHash, createPublicKey, verify as cryptoVerify, X509Certificate, constants } from "node:crypto";
import { rsaKeyFromModulus, verifyEkChain, loadTpmRoots } from "./vbs-verify.mjs";
import { parseTpmtPublic, tpmNameWith, parseTpmsAttest, tpmManufacturerOf, AIK_REQUIRED_ATTRIBUTES, TPMA_DECRYPT, TPM_ALG_SHA256, TPM_ALG_RSASSA,
         TPM_MANUFACTURERS_ON_DIE, VBS_MAX_LOG_BYTES, VBS_MAX_CERT_BYTES, VBS_MAX_CHAIN_CERTS, VBS_MAX_ATTEST_BYTES, VBS_MAX_SIG_BYTES,
         VBS_MAX_TPMT_PUBLIC_BYTES } from "./vbs-tpm.mjs";
import { parseTcgLog, replayPcrs, unhashedEvents, secureBootFromLog, EV_SEPARATOR, EV_EVENT_TAG } from "./vbs-tcglog.mjs";

export const LINUXHOST_FORMAT = "linux-tpm-host/v1";
export const LINUXHOST_BIND_DOMAIN = "enclave-linux-host-bind-v1\n";
export const LINUXHOST_TECHNOLOGY = "linux-tpm-host";
export const LINUXHOST_TIER = "linux-host";
export const LINUXHOST_MAX_STATEMENT_BYTES = 16 * 1024;
export const LINUXHOST_OMISSIONS = Object.freeze(["platform-firmware-unpinned", "option-roms-unpinned"]);
export const LINUXHOST_SCOPE = "host attach only: a host-attested boot image; never tenant capacity, never an isolation or TEE label";
export const LINUXHOST_QUOTE_PCRS = Object.freeze([0, 4, 7, 8, 9, 12, 13, 14, 15]);
// the selection of an image that quotes the option ROMs too (PCR 2); either selection is admitted, nothing else
export const LINUXHOST_QUOTE_PCRS_WITH_ROMS = Object.freeze([0, 2, 4, 7, 8, 9, 12, 13, 14, 15]);
const QUOTE_SELECTIONS = [LINUXHOST_QUOTE_PCRS, LINUXHOST_QUOTE_PCRS_WITH_ROMS];
// The host key (stage 3): an Ed25519 key the host image makes in memory at every boot, the key its reports for the
// guests it runs are signed with (relay/linuxhost-report.mjs). The image extends PCR 15 once, with
// sha256("enclave-linux-host-key-v1\n" || the 32-byte public key), before anything else can, and the firmware never
// touches PCR 15. So a quote in which PCR 15 is exactly that one extension says: the measured image, in this boot,
// chose this key. Extensions cannot be undone, so nothing that runs later can make the quote name another key.
export const LINUXHOST_KEY_PCR = 15, LINUXHOST_KEY_DOMAIN = "enclave-linux-host-key-v1\n";
export const linuxHostKeyPcr = (publicKey) => createHash("sha256").update(Buffer.alloc(32)).update(createHash("sha256").update(LINUXHOST_KEY_DOMAIN).update(publicKey).digest()).digest();
export const LINUXHOST_REPLAYED_PCRS = Object.freeze([4, 7, 8, 9, 12, 13, 14]);
// PCRs that must hold no event at all: 8 is a boot loader's (GRUB commands), 14 is shim's MOK list,
// 12 and 13 are systemd-stub's command line override, credentials and extension images
export const LINUXHOST_EMPTY_PCRS = Object.freeze([8, 12, 13, 14]);
const EV_EFI_ACTION = 0x80000007, EV_EFI_BOOT_SERVICES_APPLICATION = 0x80000003;

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ZERO = Buffer.alloc(32, 0);
const sha256 = (...parts) => { const h = createHash("sha256"); for (const p of parts) h.update(p); return h.digest(); };
const hexOf = (b) => Buffer.from(b).toString("hex");
const eq = (a, b) => { if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };
const b64cap = (cap) => 4 * Math.ceil(cap / 3) + 4;
const buf = (v, cap) => { if (typeof v !== "string" || !v.length || v.length > b64cap(cap)) return null; const b = Buffer.from(v, "base64"); return b.length && b.length <= cap ? b : null; };

// bound = domain || spki(44, Ed25519) || nonce(32) || sha256(statement)(32): every part fixed width. The domain differs
// from the Windows node's, so neither format's quote verifies as the other.
export function linuxHostBinding(spki, nonce, statementBytes) {
  if (!Buffer.isBuffer(spki) || spki.length !== 44 || !spki.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) throw new Error("linux-host transportKey must be an Ed25519 SPKI (44 bytes)");
  if (!Buffer.isBuffer(nonce) || nonce.length !== 32) throw new Error("linux-host nonce must be 32 bytes");
  if (!Buffer.isBuffer(statementBytes) || !statementBytes.length || statementBytes.length > LINUXHOST_MAX_STATEMENT_BYTES) throw new Error(`linux-host statement must be 1..${LINUXHOST_MAX_STATEMENT_BYTES} bytes`);
  return Buffer.concat([Buffer.from(LINUXHOST_BIND_DOMAIN), spki, nonce, sha256(statementBytes)]);
}

// policy: { ekRoots: PEM bundle, ekRootPins?: [sha256], images: [an admitted boot image], now? }. An image is the
// SHA-256 hex of the file firmware starts, or "IMAGE:KERNEL" to also name the kernel inside it: some firmware (seen on
// an AMI machine, 2026-12-05) records the kernel a unified image starts from its own memory as a second boot
// application, and some (OVMF) records the image alone. Both are the same boot; the kernel is a section of the image,
// so its digest is fixed by the image's and is listed beside it.
// Nothing else is read: there is no flag that relaxes a check.
function normalizePolicy(policy = {}) {
  const trust = policy.ekRoots ? loadTpmRoots(policy.ekRoots) : { roots: [], intermediates: [], pins: [] };
  if (Array.isArray(policy.ekRootPins) && policy.ekRootPins.length) { const pins = new Set(policy.ekRootPins.map((p) => String(p).toLowerCase())); trust.pins = trust.pins.filter((p) => pins.has(p)); }
  const images = new Map();   // image digest -> the kernel digest listed beside it, or null
  for (const h of (Array.isArray(policy.images) ? policy.images : [])) { const m = /^([0-9a-f]{64})(?::([0-9a-f]{64}))?$/.exec(String(h).toLowerCase()); if (m) images.set(m[1], m[2] || null); }
  return { trust, images, now: policy.now || Date.now() };
}

export function verifyLinuxHostEvidence({ evidence, nonce, transportKeySpki = null, expectedCredential = null, mintedFor = null } = {}, policy = {}) {
  const pol = normalizePolicy(policy);
  const checks = [], warnings = [];
  const check = (name, ok, detail = "") => { checks.push({ name, ok: !!ok, detail }); return !!ok; };
  const skip = (name, why) => { checks.push({ name, ok: false, detail: `not checked: ${why}`, skipped: true }); return false; };
  const ev = evidence && typeof evidence === "object" ? evidence : {};
  const statementBytes = buf(ev.statement, LINUXHOST_MAX_STATEMENT_BYTES);

  // ---- 8. the transcript, computed first: the challenge the quote must carry
  let bound = null, challenge = null;
  try { bound = linuxHostBinding(transportKeySpki, nonce, statementBytes); challenge = sha256(bound); check("8 binding: Ed25519 transportKey, 32-byte nonce, a bounded statement", true); }
  catch (e) { check("8 binding: Ed25519 transportKey, 32-byte nonce, a bounded statement", false, e.message); }

  // ---- 1. EK certificate: pinned root, on-die manufacturer, the one the credential was minted for
  let ekDer = buf(ev.ek && ev.ek.cert, VBS_MAX_CERT_BYTES), ekLeaf = null;
  {
    const chainRaw = ev.ek && Array.isArray(ev.ek.chain) ? ev.ek.chain : [];
    const extra = [];
    try {
      if (!ekDer) throw new Error("ek.cert missing or oversized");
      if (chainRaw.length > VBS_MAX_CHAIN_CERTS) throw new Error("ek.chain exceeds certificate-count limit");
      ekLeaf = new X509Certificate(ekDer);
      for (const c of chainRaw) { const d = buf(c, VBS_MAX_CERT_BYTES); if (!d) throw new Error("ek.chain entry missing or oversized"); extra.push(new X509Certificate(d)); }
      check("1 ek: certificate and chain parse", true, `${extra.length} intermediate(s) supplied`);
    } catch (e) { ekLeaf = null; check("1 ek: certificate and chain parse", false, e.message); }
    if (ekLeaf) {
      if (!pol.trust.pins.length) check("1 ek: chains to a pinned TPM root", false, "no pinned TPM roots in policy: refusing (fail closed)");
      else { const r = verifyEkChain(ekLeaf, extra, pol.trust, pol.now); check("1 ek: chains to a pinned TPM root", r.ok, r.ok ? "" : r.reason); }
      let mfr = null; try { mfr = tpmManufacturerOf(ekDer); } catch (e) { warnings.push(`ek SAN: ${e.message}`); }
      // LAB ONLY: policy.labTpmMakers names further makers (a software TPM's) for a rehearsal in a VM. No relay's
      // configuration and no release image sets it: the hub's policy is built from two settings (roots, images), and a
      // host image carries the list only when it was built as a lab image, which is another image with another digest.
      const labMaker = !!mfr && !TPM_MANUFACTURERS_ON_DIE[mfr] && Array.isArray(policy.labTpmMakers) && policy.labTpmMakers.includes(mfr);
      if (labMaker) warnings.push(`LAB: TPM maker ${mfr} admitted by the lab policy; this is not an on-die TPM`);
      check("1 ek: on-die firmware TPM (SAN tpmManufacturer AMD/Intel)", !!mfr && (!!TPM_MANUFACTURERS_ON_DIE[mfr] || labMaker), mfr ? `id:${mfr}${labMaker ? " (LAB maker)" : ""}` : "no tcg-at-tpmManufacturer in the SAN");
      check("1 ek: the certificate the credential was minted for", !!(mintedFor && Buffer.isBuffer(mintedFor.ekCert)) && eq(mintedFor.ekCert, ekDer), mintedFor && mintedFor.ekCert ? "" : "no mint record: refusing (fail closed)");
    } else for (const n of ["1 ek: chains to a pinned TPM root", "1 ek: on-die firmware TPM (SAN tpmManufacturer AMD/Intel)", "1 ek: the certificate the credential was minted for"]) skip(n, "certificate did not parse");
  }

  // ---- 2. the quoting key
  let aikKey = null, aikName = null;
  {
    const raw = buf(ev.quote && ev.quote.aikPub, VBS_MAX_TPMT_PUBLIC_BYTES);
    let aik = null;
    try {
      if (!raw) throw new Error("quote.aikPub missing or oversized");
      aik = parseTpmtPublic(raw);
      if (aik.nameAlg !== TPM_ALG_SHA256) throw new Error("quoting key nameAlg is not SHA-256");
      if (aik.scheme.alg !== TPM_ALG_RSASSA || aik.scheme.hash !== TPM_ALG_SHA256) throw new Error("quoting key scheme is not RSASSA/SHA-256");
      aikKey = rsaKeyFromModulus(aik.modulus, aik.exponent); aikName = tpmNameWith(sha256, raw);
      check("2 aik: TPMT_PUBLIC parses (RSA, SHA-256 name, RSASSA-SHA256)", true, `RSA-${aik.keyBits}`);
    } catch (e) { aik = null; aikKey = null; check("2 aik: TPMT_PUBLIC parses (RSA, SHA-256 name, RSASSA-SHA256)", false, e.message); }
    if (aik) {
      check("2 aik: attributes fixedTPM|fixedParent|sensitiveDataOrigin|restricted|sign, not decrypt", (aik.attributes & AIK_REQUIRED_ATTRIBUTES) === AIK_REQUIRED_ATTRIBUTES && !(aik.attributes & TPMA_DECRYPT), `attrs=0x${aik.attributes.toString(16).padStart(8, "0")}`);
      check("2 aik: name is the one the credential was minted for", !!(mintedFor && Buffer.isBuffer(mintedFor.aikName)) && eq(mintedFor.aikName, aikName), mintedFor && mintedFor.aikName ? `name ${hexOf(aikName).slice(0, 20)}...` : "no mint record: refusing (fail closed)");
    } else for (const n of ["2 aik: attributes fixedTPM|fixedParent|sensitiveDataOrigin|restricted|sign, not decrypt", "2 aik: name is the one the credential was minted for"]) skip(n, "TPMT_PUBLIC did not parse");
  }

  // ---- 3. the credential round trip
  {
    const got = buf(ev.credential, 64);
    check("3 credential: activated credential == the one minted for (EK, AK name)", Buffer.isBuffer(expectedCredential) && expectedCredential.length === 32 && got && eq(got, expectedCredential),
          !Buffer.isBuffer(expectedCredential) ? "no credential was minted for this attach" : !got ? "evidence.credential missing" : "");
  }

  // ---- 5. the log
  let events = null, pcrs = null;
  {
    const logRaw = buf(ev.log, VBS_MAX_LOG_BYTES);
    try {
      if (!logRaw) throw new Error("log missing or oversized");
      const parsed = parseTcgLog(logRaw, { maxBytes: VBS_MAX_LOG_BYTES });
      if (!parsed.algs.has(TPM_ALG_SHA256)) throw new Error("log carries no SHA-256 bank");
      events = parsed.events; pcrs = replayPcrs(events);
      check("5 log: parses (TCG 2.0 crypto-agile, SHA-256 bank)", true, `${events.length} events`);
    } catch (e) { events = null; check("5 log: parses (TCG 2.0 crypto-agile, SHA-256 bank)", false, e.message); }
    // only PCR 7's variable events: a Linux log's EV_EVENT_TAG records are the kernel's, not Windows SIPA records
    if (events) { const bad = unhashedEvents(events).filter((e) => e.pcr === 7); check("5 log: every PCR 7 variable event hashes to its recorded digest", !bad.length, bad.length ? `edited events at ${JSON.stringify(bad.slice(0, 4))}` : ""); }
    else skip("5 log: every PCR 7 variable event hashes to its recorded digest", "log did not parse");
  }

  // ---- 4. the quote
  let quote = null, pcr0Hex = null, pcr2Hex = null;
  const hostKey = (() => { const k = buf(ev.hostKey, 64); return k && k.length === 32 ? k : null; })();
  const selName = QUOTE_SELECTIONS.map((s) => `{${s.join(",")}}`).join(" or ");
  {
    const attestRaw = buf(ev.quote && ev.quote.attest, VBS_MAX_ATTEST_BYTES), sigRaw = buf(ev.quote && ev.quote.sig, VBS_MAX_SIG_BYTES);
    try { if (!attestRaw) throw new Error("quote.attest missing or oversized"); quote = parseTpmsAttest(attestRaw); check("4 quote: TPMS_ATTEST parses (TPM_GENERATED, TPM_ST_ATTEST_QUOTE)", true); }
    catch (e) { quote = null; check("4 quote: TPMS_ATTEST parses (TPM_GENERATED, TPM_ST_ATTEST_QUOTE)", false, e.message); }
    if (quote && aikKey) {
      let ok = false; try { ok = !!sigRaw && cryptoVerify("sha256", quote.raw, { key: aikKey, padding: constants.RSA_PKCS1_PADDING }, sigRaw); } catch { ok = false; }
      check("4 quote: signature verifies with the quoting key (RSASSA-PKCS1v15-SHA256)", ok, sigRaw ? "" : "quote.sig missing or oversized");
    } else skip("4 quote: signature verifies with the quoting key (RSASSA-PKCS1v15-SHA256)", quote ? "quoting key did not parse" : "quote did not parse");
    if (quote) {
      check("4 quote: extraData == challenge", !!challenge && eq(quote.extraData, challenge), challenge ? "" : "no challenge (the transcript failed)");
      const sel = quote.pcrSelect.length === 1 && quote.pcrSelect[0].hash === TPM_ALG_SHA256 ? quote.pcrSelect[0].pcrs : null;
      const exact = !!sel && QUOTE_SELECTIONS.some((want) => sel.length === want.length && want.every((p) => sel.includes(p)));
      check(`4 quote: PCR selection is exactly the SHA-256 bank over ${selName}`, exact, `selected ${sel ? `{${sel.join(",")}}` : "(not a single SHA-256 selection)"}`);
      pcr0Hex = typeof ev.pcr0 === "string" && /^[0-9a-fA-F]{64}$/.test(ev.pcr0) ? ev.pcr0.toLowerCase() : null;
      // PCR 2 is read from the TPM like PCR 0 (the option ROMs' events are not replayed here); only a quote that selects it
      const romsQuoted = !!sel && sel.includes(2);
      pcr2Hex = romsQuoted && typeof ev.pcr2 === "string" && /^[0-9a-fA-F]{64}$/.test(ev.pcr2) ? ev.pcr2.toLowerCase() : null;
      if (pcrs && exact) {
        // a PCR the log never extends is all zeros in the TPM; the quote must agree, so an unlogged extension refuses
        const parts = [...sel].sort((a, b) => a - b).map((p) => (p === 0 ? (pcr0Hex ? Buffer.from(pcr0Hex, "hex") : null) : p === 2 ? (pcr2Hex ? Buffer.from(pcr2Hex, "hex") : null)
          : p === LINUXHOST_KEY_PCR && hostKey && !pcrs.has(p) ? linuxHostKeyPcr(hostKey) : pcrs.get(p) || ZERO));
        check("4 quote: PCR digest == sha256(PCR0 || the log's replay of every other quoted PCR)", parts.every(Boolean) && eq(sha256(...parts), quote.pcrDigest),
              parts.every(Boolean) ? "" : (pcr0Hex ? "evidence.pcr2 missing" : "evidence.pcr0 missing"));
      } else skip("4 quote: PCR digest == sha256(PCR0 || the log's replay of every other quoted PCR)", pcrs ? "selection unusable" : "log did not replay");
    } else for (const n of ["4 quote: extraData == challenge", `4 quote: PCR selection is exactly the SHA-256 bank over ${selName}`, "4 quote: PCR digest == sha256(PCR0 || the log's replay of every other quoted PCR)"]) skip(n, "quote did not parse");
  }

  // ---- 5. the boot state: Secure Boot on, firmware -> one listed image, nothing else in the chain
  let secureBoot = null, image = null;
  const imageName = "5 log: PCR 4 holds one listed image and nothing else (but that image's own kernel)";
  if (events) {
    try { secureBoot = secureBootFromLog(events); } catch { secureBoot = null; }
    check("5 log: Secure Boot on (PCR 7 SecureBoot variable; no dev tier)", secureBoot === 1, `log: ${secureBoot}`);
    const on4 = events.filter((e) => e.pcr === 4);
    const apps = on4.filter((e) => e.type === EV_EFI_BOOT_SERVICES_APPLICATION);
    const other = on4.filter((e) => ![EV_EFI_BOOT_SERVICES_APPLICATION, EV_EFI_ACTION, EV_SEPARATOR].includes(e.type));
    const digest = apps.length ? apps[0].digests.get(TPM_ALG_SHA256) : null;
    const second = apps.length === 2 ? apps[1].digests.get(TPM_ALG_SHA256) : null;
    if (!pol.images.size) check(imageName, false, "no boot images in policy: refusing (fail closed)");
    else if (other.length) check(imageName, false, `PCR 4 carries ${other.length} event(s) of an unexpected kind (0x${other[0].type.toString(16)})`);
    else if (!digest || apps.length > 2) check(imageName, false, `${apps.length} boot applications (a shim or boot loader in front of the image, or none)`);
    else if (!pol.images.has(hexOf(digest))) { check(imageName, false, apps.length === 1 ? `image ${hexOf(digest)} is not listed` : `2 boot applications and the first, ${hexOf(digest)}, is not a listed image (a shim or boot loader in front of the image)`); if (apps.length === 1) image = hexOf(digest); }
    else if (apps.length === 2 && (!second || pol.images.get(hexOf(digest)) !== hexOf(second))) check(imageName, false, `the listed image started a second application, ${second ? hexOf(second) : "?"}, which is not the kernel listed for it`);
    else { image = hexOf(digest); check(imageName, true, `image ${image.slice(0, 16)}...${apps.length === 2 ? " and its own kernel" : ""}`); }
    // PCR 9: the kernel's own EFI stub records the initrd and command line it was handed (EV_EVENT_TAG). In a unified
    // image both are sections of the file PCR 4 already fixes, so those records are tolerated; a boot loader's file
    // measurements (EV_IPL) are not.
    { const foreign = events.filter((e) => e.pcr === 9 && e.type !== EV_EVENT_TAG).length; check("5 log: PCR 9 holds only the kernel's own records (no boot loader files)", foreign === 0, foreign ? `${foreign} boot loader event(s)` : ""); }
    for (const p of LINUXHOST_EMPTY_PCRS) { const n = events.filter((e) => e.pcr === p).length; check(`5 log: nothing measured into PCR ${p}`, n === 0, n ? `${n} event(s)` : ""); }
  } else {
    skip("5 log: Secure Boot on (PCR 7 SecureBoot variable; no dev tier)", "log unusable"); skip(imageName, "log unusable");
    skip("5 log: PCR 9 holds only the kernel's own records (no boot loader files)", "log unusable");
    for (const p of LINUXHOST_EMPTY_PCRS) skip(`5 log: nothing measured into PCR ${p}`, "log unusable");
  }

  // ---- 6. the host key: the one thing on PCR 15 (the quote's PCR digest above already used the value it implies)
  check("6 host key: the image's key for this boot is the one extension of PCR 15", !!hostKey && !!events && !events.some((e) => e.pcr === LINUXHOST_KEY_PCR),
        !hostKey ? "evidence names no host key (32 bytes, Ed25519)" : !events ? "log unusable" : events.some((e) => e.pcr === LINUXHOST_KEY_PCR) ? "the firmware log extends PCR 15" : "");

  // ---- 8. possession: the transport key signed OUR transcript
  {
    const sig = buf(ev.signature, 128);
    let ok = false;
    if (bound && sig && sig.length === 64) { try { ok = cryptoVerify(null, bound, createPublicKey({ key: transportKeySpki, format: "der", type: "spki" }), sig); } catch { ok = false; } }
    check("8 possession: Ed25519 signature over bound verifies with transportKey", ok, !bound ? "no transcript" : !sig ? "evidence.signature missing" : sig.length !== 64 ? `signature is ${sig.length} bytes` : "");
  }

  // ---- the host's statement: bound and recorded, never read for a decision
  let hostStatement = null;
  if (statementBytes) { let json = null; try { json = JSON.parse(statementBytes.toString("utf8")); } catch { json = null; } hostStatement = { sha256: hexOf(sha256(statementBytes)), json, note: "the node's own statement: recorded, never read for admission" }; }

  const reasons = checks.filter((c) => !c.ok).map((c) => (c.detail ? `${c.name}: ${c.detail}` : c.name));
  const ok = !reasons.length;
  return { ok, admissible: ok, scope: LINUXHOST_SCOPE, format: LINUXHOST_FORMAT, tier: ok ? LINUXHOST_TIER : null, technology: LINUXHOST_TECHNOLOGY, hostExcluded: false, teeCpu: null,
           measurement: null, omissions: [...LINUXHOST_OMISSIONS], reasons, checks, warnings,
           boot: ok ? { image, secureBoot, resetCount: quote ? quote.clockInfo.resetCount : null, pcr0: pcr0Hex, pcr2: pcr2Hex,
                        pcrs: Object.fromEntries(LINUXHOST_REPLAYED_PCRS.map((p) => [p, hexOf(pcrs.get(p) || ZERO)])),
                        ekCertSha256: ekDer ? hexOf(sha256(ekDer)) : null, akName: aikName ? hexOf(aikName) : null, hostKey: hostKey ? hexOf(hostKey) : null } : null,
           hostStatement };
}
