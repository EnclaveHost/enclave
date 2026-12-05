// linux/host/lab-attach.mjs - one "linux-tpm-host/v1" attach exchange against a real TPM, with this process playing the
// relay: it draws the nonce, mints the credential, and judges the frame with relay/linuxhost-verify.mjs. LAB ONLY: it
// talks to no relay and admits nothing. The TPM tool runs on the host named by --ssh (as root, through sudo), or here.
//   node linux/host/lab-attach.mjs [--ssh HOST] [--tool PATH_ON_HOST] [--image SHA256]... [--save FRAME.json]
//   node linux/host/lab-attach.mjs --agent http://HOST:PORT [--roots LAB_CA.pem] [--image SHA256]...
//   node linux/host/lab-attach.mjs --replay FRAME.json [--roots LAB_CA.pem] [--image SHA256]... [--expect-nonce HEX]
// --nonce HEX uses a nonce drawn elsewhere, --images-file adds one digest per line. --replay judges a run that --save
// recorded (the host image's own self-test writes one, since it may have no network): the same checks on the same
// bytes, with the nonce and credential taken from the file, so it shows what the TPM signed and not that it was
// asked just now, unless --expect-nonce names a nonce the caller drew before that boot.
// --agent talks to the host image's own lab agent (linux/host/lab-agent.mjs): nobody can log in to that image, so it
// builds the frame itself and holds the transport key. --roots replaces the pinned TPM roots, for a software TPM whose
// certificate a lab CA issued; such a TPM still fails the on-die check, so it can never come out admissible.
// Prints every check and exits 0 only when the evidence is admissible under the given image list.
import { execFileSync } from "node:child_process";
import { randomBytes, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import { makeCredential, ekPublicFrom } from "../../relay/vbs-credential.mjs";
import { tpmNameOf } from "../../relay/vbs-verify.mjs";
import { VBS_DEFAULT_EK_ROOTS } from "../../relay/vbs-policy.mjs";
import { verifyLinuxHostEvidence } from "../../relay/linuxhost-verify.mjs";
import { linuxHostKeys, buildLinuxHostFrame, parseToolOutput } from "./linuxhost-evidence.mjs";

const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const all = (k) => args.flatMap((a, i) => (a === k ? [args[i + 1]] : []));
const HEX64 = /^[0-9a-f]{64}(:[0-9a-f]{64})?$/;
const images = [...all("--image"), ...all("--images-file").flatMap((f) => fs.readFileSync(f, "utf8").split(/\s+/).filter((l) => HEX64.test(l)))];
const judge = ({ frame, spki, nonce, credential, ekCert, aikName }) => {
  const res = verifyLinuxHostEvidence({ evidence: JSON.parse(Buffer.from(frame.rad.body, "base64").toString("utf8")), nonce, transportKeySpki: spki, expectedCredential: credential, mintedFor: { ekCert, aikName } },
                                      { ekRoots: fs.readFileSync(opt("--roots") || VBS_DEFAULT_EK_ROOTS, "utf8"), images });
  const m = res.checks.find((c) => /listed image/.test(c.name));
  if (m && !m.ok && /^image .* is not listed$/.test(m.detail || "")) console.log(`note   the booted image's digest: ${m.detail.replace(/^image | is not listed$/g, "")}`);
  for (const c of res.checks) console.log(`${c.ok ? "pass  " : c.skipped ? "skip  " : "REFUSE"} ${c.name}${c.detail ? `  [${c.detail}]` : ""}`);
  for (const w of res.warnings) console.log(`warn   ${w}`);
  console.log(res.admissible ? `ADMISSIBLE as ${res.tier} (${res.scope})` : `NOT ADMISSIBLE: ${res.reasons.length} check(s) refused`);
  process.exit(res.admissible ? 0 : 1);
};
if (opt("--replay")) {
  const r = JSON.parse(fs.readFileSync(opt("--replay"), "utf8")), b = (k, enc) => Buffer.from(r[k], enc);
  if (opt("--expect-nonce") && opt("--expect-nonce") !== r.nonce) { console.log("REFUSE the recorded run did not use the expected nonce"); process.exit(1); }
  console.log(`note   replay of a recorded run, nonce ${r.nonce.slice(0, 16)}...${opt("--expect-nonce") ? " (the one expected)" : " (not checked against any drawn here)"}`);
  judge({ frame: r.frame, spki: b("spki", "base64"), nonce: b("nonce", "hex"), credential: b("credential", "hex"), ekCert: b("ekCert", "base64"), aikName: b("aikName", "hex") });
}
const ssh = opt("--ssh"), tool = opt("--tool", "/usr/local/lib/enclave/tpm-evidence.sh");
const direct = !ssh && process.getuid?.() === 0;   // already root (the host image has no sudo)
const run = (argv) => { const a = direct ? argv.slice(2) : argv; return execFileSync(ssh ? "ssh" : a[0], ssh ? ["-oBatchMode=yes", ssh, a.join(" ")] : a.slice(1), { maxBuffer: 16 << 20 }); };
const tpm = async (cmd) => { if (!/^[a-z]+( [0-9a-f]+)*$/.test(cmd)) throw new Error("bad TPM command"); return parseToolOutput(run(["sudo", "-n", "sh", tool, ...cmd.split(" ")]).toString("utf8")); };
const readLog = (p) => { if (!/^\/sys\/kernel\/security\/[a-z0-9/_]+$/.test(p)) throw new Error("unexpected log path"); return run(["sudo", "-n", "cat", p]); };

const agent = opt("--agent");
const post = async (path, body = {}) => { const r = await fetch(new URL(path, agent), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json(); if (!r.ok) throw new Error(`agent ${path}: ${j.error || r.status}`); return j; };
const transport = generateKeyPairSync("ed25519");
let spki = transport.publicKey.export({ type: "spki", format: "der" });
const nonce = opt("--nonce") ? Buffer.from(opt("--nonce"), "hex") : randomBytes(32);
if (nonce.length !== 32) throw new Error("--nonce is 32 bytes of hex");
// round 1: the keys, and a credential only that TPM can recover
const keys = agent ? await post("/keys") : await linuxHostKeys(tpm);
const ekCert = Buffer.from(keys.ek, "base64"), aikName = tpmNameOf(Buffer.from(keys.aikPub, "base64"));
if (!aikName.equals(Buffer.from(keys.aikName, "base64"))) throw new Error("aikName is not 0x000B || sha256(aikPub)");
const credential = randomBytes(32);
const { credentialBlob, secret } = makeCredential(ekPublicFrom(ekCert), aikName, credential);
// round 2: the frame, judged as the relay would
const frame = agent ? await post("/attest", { nonce: nonce.toString("base64"), credentialBlob: credentialBlob.toString("base64"), secret: secret.toString("base64") })
                    : await buildLinuxHostFrame({ nonce, credentialBlob, secret, spki, privateKey: transport.privateKey, tpm, readLog, statement: { stated: true, lab: true } });
if (agent) spki = Buffer.from(frame.rad.transportKey, "base64");   // the image's own key: the quote and the signature must both name it
if (opt("--save")) fs.writeFileSync(opt("--save"), JSON.stringify({ frame, spki: spki.toString("base64"), ekCert: ekCert.toString("base64"), nonce: nonce.toString("hex"), credential: credential.toString("hex"), aikName: aikName.toString("hex") }));
judge({ frame, spki, nonce, credential, ekCert, aikName });
