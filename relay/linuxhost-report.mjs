// relay/linuxhost-report.mjs - the report a Linux host gives a guest it runs (stage 3 of docs/design/linux-shield-host.md).
// The host image is the only thing that can say what it started, so it says it under the key it made for this boot
// (relay/linuxhost-verify.mjs, the host key on PCR 15): the role the hypervisor's identity key plays on a Windows
// Shield host and the processor's key plays on SEV-SNP. LAB: no relay admits the host format, so no verdict rests on
// this yet.
//
//   launch = sha256("enclave-linux-host-launch-v1\n" || sha256(kernel) || sha256(initrd) || sha256(command line))
//            what the host handed the guest's first instruction: the host hashes the bytes it boots, the guest says nothing
//   report (240 bytes) =
//       "ELHR" u32le(1)     8   format and version
//       launch             32
//       deployment         32   chosen by the host at launch, as HOST_DATA is on SEV-SNP
//       data               64   the guest's own words: what it asks to have bound (a connection's key and nonce)
//       host key id        32   sha256(the host key's 32 public bytes): which boot of which host
//       guest SVN u32le, 0  8   the launch's security version, from the launcher's request (0 when none)
//       signature          64   Ed25519(host key, "enclave-linux-host-report-v1\n" || the 176 bytes before)
// A report shows which image a host started for which deployment. It does not show that the host cannot read the
// guest: there is no memory encryption on this tier, and the host is not excluded.
import { createHash, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";

export const LINUXHOST_REPORT_BYTES = 240, LINUXHOST_REPORT_DOMAIN = "enclave-linux-host-report-v1\n", LINUXHOST_LAUNCH_DOMAIN = "enclave-linux-host-launch-v1\n";
const MAGIC = Buffer.from("ELHR\x01\x00\x00\x00", "latin1"), BODY = 176;
const sha256 = (...p) => { const h = createHash("sha256"); for (const x of p) h.update(x); return h.digest(); };
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
export const linuxHostKeyObject = (raw) => { if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new Error("a host key is 32 bytes"); return createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: "der", type: "spki" }); };
export const linuxHostKeyId = (raw) => sha256(raw);

// the launch digest from the three hashes (each 32 bytes): callers hash the files, or the command line's bytes
export function linuxHostLaunchDigest({ kernelSha256, initrdSha256, cmdlineSha256 }) {
  for (const h of [kernelSha256, initrdSha256, cmdlineSha256]) if (!Buffer.isBuffer(h) || h.length !== 32) throw new Error("three 32-byte hashes");
  return sha256(LINUXHOST_LAUNCH_DOMAIN, kernelSha256, initrdSha256, cmdlineSha256);
}

// the host's side: privateKey is the boot's Ed25519 KeyObject, publicKey its 32 raw bytes
export function signLinuxHostReport({ launch, deployment, data, guestSvn = 0 }, privateKey, publicKey) {
  if (!Buffer.isBuffer(launch) || launch.length !== 32 || !Buffer.isBuffer(deployment) || deployment.length !== 32 || !Buffer.isBuffer(data) || data.length !== 64) throw new Error("launch(32), deployment(32), data(64)");
  if (!Number.isInteger(guestSvn) || guestSvn < 0 || guestSvn > 0xffffffff) throw new Error("guest SVN is a u32");
  const svn = Buffer.alloc(8); svn.writeUInt32LE(guestSvn, 0);
  const body = Buffer.concat([MAGIC, launch, deployment, data, linuxHostKeyId(publicKey), svn]);
  return Buffer.concat([body, edSign(null, Buffer.concat([Buffer.from(LINUXHOST_REPORT_DOMAIN), body]), privateKey)]);
}

// The verifier's side. hostKey is 32 raw bytes the CALLER took from a host boot it authenticated, never from the
// report or the guest. -> { ok: true, launch, deployment, data, guestSvn } (hex, data a Buffer) | { ok: false, reason }
export function verifyLinuxHostReport(report, hostKey) {
  const no = (reason) => ({ ok: false, reason });
  try {
    if (!Buffer.isBuffer(report) || report.length !== LINUXHOST_REPORT_BYTES) return no("a report is 240 bytes");
    if (!report.subarray(0, 8).equals(MAGIC)) return no("not a Linux host report of this version");
    if (!Buffer.isBuffer(hostKey) || hostKey.length !== 32) return no("no authenticated host key");
    if (!report.subarray(136, 168).equals(linuxHostKeyId(hostKey))) return no("the report names another boot's host key");
    if (!report.subarray(172, 176).equals(Buffer.alloc(4))) return no("reserved bytes are set");
    if (!edVerify(null, Buffer.concat([Buffer.from(LINUXHOST_REPORT_DOMAIN), report.subarray(0, BODY)]), linuxHostKeyObject(hostKey), report.subarray(BODY))) return no("the signature is not the host key's");
    return { ok: true, launch: report.subarray(8, 40).toString("hex"), deployment: report.subarray(40, 72).toString("hex"), data: Buffer.from(report.subarray(72, 136)), guestSvn: report.readUInt32LE(168) };
  } catch (e) { return no(e.message); }
}

// ---- a whole-VM guest's document, judged against a version's launch list (the relay's tenant lane and the agent's
// verifier, network/linuxhost-vm-app.mjs, share this one implementation) ----
export const LINUXHOST_VM_FORMAT = "linux-host-vm-v1";
const HEX64 = /^[0-9a-f]{64}$/, DEPLOYMENT = /^0x[0-9a-f]{64}$/;
// A version's launch identities on a Linux host: 1 to 16, each launch digest once with a guest SVN, no field this
// reader does not know.
export function validLinuxHostLaunch(launch) {
  return Array.isArray(launch) && launch.length >= 1 && launch.length <= 16 && launch.every((e) => e && typeof e === "object" && !Array.isArray(e) &&
    Object.keys(e).sort().join() === "guestSvn,launchDigest" && typeof e.launchDigest === "string" && HEX64.test(e.launchDigest) &&
    Number.isSafeInteger(e.guestSvn) && e.guestSvn >= 0 && e.guestSvn <= 0xffffffff) && new Set(launch.map((e) => e.launchDigest)).size === launch.length;
}
// Enclave Shield is one tier whatever system the Shield host runs (the owner's direction, 2026-12-05 and 2026-12-08),
// so a whole-VM version lists every Shield launch of its image in ONE list, shield.launch. An entry is one of two
// boot forms, because the two kinds of host start a guest from different bytes:
//   {bootDigest, guestSvn[, identity]}   a boot under Hyper-V (the paravisor's report calls it the measurement)
//   {launchDigest, guestSvn}             a boot under a Linux Shield host (kernel, initrd and command line)
// -> { hyperv: [...], linux: [...] } in the order given, or null for a list that is not 1 to 16 objects of one form
// each. Each form's own fields are judged by its validator (validLinuxHostLaunch here, validShieldLaunch in
// network/snp-vm-app.mjs).
export function splitShieldLaunch(launch) {
  if (!Array.isArray(launch) || launch.length < 1 || launch.length > 16) return null;
  const hyperv = [], linux = [];
  for (const e of launch) {
    if (!e || typeof e !== "object" || Array.isArray(e)) return null;
    const boot = Object.hasOwn(e, "bootDigest"), launched = Object.hasOwn(e, "launchDigest");
    if (boot === launched) return null;   // neither form, or both at once
    (launched ? linux : hyperv).push(e);
  }
  return { hyperv, linux };
}
// The Linux-host launches of a parsed whole-VM version config: the Linux entries of shield.launch, or the older
// separate linuxHost section (versions published before the list was one keep working; a version may use one place,
// not both). -> the list, or undefined when the version lists none. Throws when what is there is malformed.
export function versionLinuxHostLaunch(cfg) {
  let fromShield;
  if (cfg && cfg.shield !== undefined) {
    const s = cfg.shield, parts = s && typeof s === "object" && !Array.isArray(s) && Object.keys(s).join() === "launch" ? splitShieldLaunch(s.launch) : null;
    if (!parts) throw new Error("the version's Enclave Shield launch list is malformed");
    if (parts.linux.length) { if (!validLinuxHostLaunch(parts.linux)) throw new Error("the version's Enclave Shield launch list is malformed"); fromShield = parts.linux; }
  }
  if (!cfg || cfg.linuxHost === undefined) return fromShield;
  const lh = cfg.linuxHost;
  if (!lh || typeof lh !== "object" || Array.isArray(lh) || Object.keys(lh).join() !== "launch" || !validLinuxHostLaunch(lh.launch)) throw new Error("the version's Linux host launch list is malformed");
  if (fromShield) throw new Error("the version lists its Linux host launches twice: in shield.launch and in the older linuxHost section");
  return lh.launch;
}
// the 64 bytes the guest asks its host to sign
export function linuxHostVmUserData(spki, nonce) {
  return Buffer.concat([createHash("sha256").update(spki).update(nonce).digest(), Buffer.alloc(32)]);
}
// The document against a launch list, under a host key the CALLER authenticated from a verified host boot.
// -> { ok: true, measurement, guestSvn } | { ok: false, reason }
export function judgeLinuxHostLaunchReport(doc, spki, nonce, { deploymentId, launch, hostKey } = {}) {
  const no = (reason) => ({ ok: false, reason });
  try {
    if (!Buffer.isBuffer(spki) || spki.length < 32 || spki.length > 4096 || !Buffer.isBuffer(nonce) || nonce.length !== 32) return no("actual TLS SPKI and fresh nonce required");
    if (!DEPLOYMENT.test(deploymentId || "") || /^0x0{64}$/.test(deploymentId)) return no("a whole-VM report is judged only against a named deployment");
    if (!validLinuxHostLaunch(launch)) return no("the version publishes no Linux host launch identity");
    if (doc?.format !== LINUXHOST_VM_FORMAT) return no("not a Linux host whole-VM document");
    if (typeof doc.report !== "string" || doc.report.length > 400 || !/^[A-Za-z0-9+/]+={0,2}$/.test(doc.report)) return no("no report");
    const raw = Buffer.from(doc.report, "base64");
    if (raw.length !== LINUXHOST_REPORT_BYTES) return no("no report");
    const r = verifyLinuxHostReport(raw, hostKey);
    if (!r.ok) return no(r.reason);
    if ("0x" + r.deployment !== deploymentId) return no("the report is for another deployment");
    if (!r.data.equals(linuxHostVmUserData(spki, nonce))) return no("the report does not bind this connection and nonce");
    const entry = launch.find((e) => e.launchDigest === r.launch);
    if (!entry) return no("the launch digest is not one the version lists");
    if (!(r.guestSvn >= entry.guestSvn)) return no("guest SVN below the version's");
    return { ok: true, measurement: r.launch, guestSvn: r.guestSvn };
  } catch (e) { return no(e.message); }
}
