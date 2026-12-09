// linux/host/linuxhost-evidence.mjs - builds a Linux host's attach evidence, format "linux-tpm-host/v1", for the
// verifier relay/linuxhost-verify.mjs. The design is docs/design/linux-shield-host.md. LAB CODE: no relay admits the
// format, and nothing here is a deployed capability.
//
// WHAT THIS EVIDENCE PROVES, exactly, and nothing more: a root process on this TPM's host, in this measured boot,
// chose and holds this transport key. Whether that host keeps its operator out is decided by WHICH image booted, and
// the relay reads that from the quoted boot log, never from anything this module says.
//
//   bound = "enclave-linux-host-bind-v1\n" || spki (44, Ed25519 SPKI) || nonce (32) || sha256(statementBytes) (32)
//   the TPM quote's qualifying data = sha256(bound), and the transport key signs `bound`
import { createHash, sign as edSign } from "node:crypto";
import fs from "node:fs";

export const LINUX_HOST_FORMAT = "linux-tpm-host/v1";
export const LINUX_HOST_BIND_DOMAIN = "enclave-linux-host-bind-v1\n";
export const LINUX_HOST_PROVES =
  "a root process on this TPM's host, in this measured boot, chose and holds this transport key; " +
  "it proves nothing about isolation or host exclusion by itself";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const sha256 = (b) => createHash("sha256").update(b).digest();
const b64 = (b) => Buffer.from(b).toString("base64");
const fromHex = (v, what) => { if (typeof v !== "string" || !/^([0-9a-f]{2})+$/.test(v)) throw new Error(`the TPM tool returned no ${what}`); return Buffer.from(v, "hex"); };

export function linuxHostBinding(spki, nonce, statementBytes) {
  const k = Buffer.from(spki), n = Buffer.from(nonce);
  if (k.length !== 44 || !k.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) throw new Error("the transport key must be an Ed25519 SPKI (44 bytes)");
  if (n.length !== 32) throw new Error("the nonce must be 32 bytes");
  if (!Buffer.isBuffer(statementBytes) || !statementBytes.length) throw new Error("the statement must be the exact bytes sent");
  return Buffer.concat([Buffer.from(LINUX_HOST_BIND_DOMAIN), k, n, sha256(statementBytes)]);
}

// parse the tool's "name value" lines
export const parseToolOutput = (text) => Object.fromEntries(String(text).split(/\r?\n/).filter((l) => /^[a-z0-9-]+ \S/.test(l)).map((l) => [l.slice(0, l.indexOf(" ")), l.slice(l.indexOf(" ") + 1).trim()]));

// The first round: what the relay mints a credential for. tpm(cmd) runs linux/host/tpm-evidence.sh and returns its lines.
export async function linuxHostKeys(tpm) {
  const k = await tpm("keys");
  return { t: "tpm-keys", ek: b64(fromHex(k["ek-cert"], "EK certificate")), aikPub: b64(fromHex(k["aik-pub"], "quoting key")), aikName: b64(fromHex(k["aik-name"], "quoting key name")) };
}

// The second round: the attest frame for the relay's nonce and the credential it minted.
//   statement: the host's own summary (an object or null); bound to the exchange, never read for admission
export async function buildLinuxHostFrame({ nonce, credentialBlob, secret, spki, privateKey, tpm, readLog = (p) => fs.readFileSync(p), statement = null }) {
  const statementBytes = Buffer.from(JSON.stringify(statement));
  const bound = linuxHostBinding(spki, Buffer.from(nonce), statementBytes);
  // The log is read BEFORE the quote: a PCR that moves in between makes the relay's replay fail closed.
  const bootLog = readLog((await tpm("log")).log);
  const act = await tpm(`activate ${Buffer.from(credentialBlob).toString("hex")} ${Buffer.from(secret).toString("hex")}`);
  const q = await tpm(`quote ${sha256(bound).toString("hex")}`);
  const keys = await tpm("keys");
  const hk = (await tpm("hostkey"))["host-key"];
  const evidence = {
    ...(hk ? { hostKey: b64(fromHex(hk, "host key")) } : {}),
    proves: LINUX_HOST_PROVES,
    statement: b64(statementBytes),
    signature: b64(edSign(null, bound, privateKey)),
    log: b64(bootLog),
    quote: { attest: b64(fromHex(q.attest, "quote")), sig: b64(fromHex(q.sig, "quote signature")), aikPub: b64(fromHex(q["aik-pub"], "quoting key")) },
    credential: b64(fromHex(act.credential, "activated credential")),
    ek: { cert: b64(fromHex(keys["ek-cert"], "EK certificate")), chain: [] },
    pcr0: String(q.pcr0 || ""),
    pcr2: String(q.pcr2 || ""),
  };
  return { t: "attest", rad: { format: LINUX_HOST_FORMAT, transportKey: b64(spki), body: b64(Buffer.from(JSON.stringify(evidence))) } };
}
