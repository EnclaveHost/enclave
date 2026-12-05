// linux/host/lab-guest-proof.mjs - the stage 3 chain judged from what a host image left behind (LAB):
//   the attach record (frame.json, from the image's self-test)  ->  the boot's host key  ->  a tenant guest's report
//   node linux/host/lab-guest-proof.mjs --frame FRAME.json --expect-nonce HEX --image IMAGE[:KERNEL] [--roots CA.pem]
//        --result tenant-result.txt --kernel FILE --initrd FILE --cmdline FILE --deployment 0xHEX --data HEX128
//        [--software-tpm]
// It re-judges the host's attach as the relay would, takes the host key from that verdict and nowhere else, checks the
// report under it, and compares what the report says with what the tester handed the host: the launch digest of
// these three files, this deployment, these 64 bytes. --software-tpm accepts a host whose ONLY refusal is that its
// TPM is not an on-die one (a VM rehearsal), and says so. Exits 0 only when every step holds.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { verifyLinuxHostEvidence } from "../../relay/linuxhost-verify.mjs";
import { verifyLinuxHostReport, linuxHostLaunchDigest } from "../../relay/linuxhost-report.mjs";
import { VBS_DEFAULT_EK_ROOTS } from "../../relay/vbs-policy.mjs";

const args = process.argv.slice(2), opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; }, has = (k) => args.includes(k);
const sha = (b) => createHash("sha256").update(b).digest();
let bad = 0; const step = (ok, name, detail = "") => { console.log(`${ok ? "pass  " : "REFUSE"} ${name}${detail ? `  [${detail}]` : ""}`); if (!ok) bad++; return ok; };

const r = JSON.parse(fs.readFileSync(opt("--frame"), "utf8")), b = (k, enc) => Buffer.from(r[k], enc);
step(r.nonce === opt("--expect-nonce"), "the attach record used the nonce drawn before that boot");
const host = verifyLinuxHostEvidence({ evidence: JSON.parse(Buffer.from(r.frame.rad.body, "base64").toString("utf8")), nonce: b("nonce", "hex"), transportKeySpki: b("spki", "base64"), expectedCredential: b("credential", "hex"), mintedFor: { ekCert: b("ekCert", "base64"), aikName: b("aikName", "hex") } },
                                    { ekRoots: fs.readFileSync(opt("--roots") || VBS_DEFAULT_EK_ROOTS, "utf8"), images: [opt("--image")] });
const refused = host.checks.filter((c) => !c.ok).map((c) => c.name);
const softOnly = has("--software-tpm") && refused.length === 1 && /on-die firmware TPM/.test(refused[0]);
step(host.admissible || softOnly, "the host's attach is admissible", host.admissible ? `${host.checks.length} checks` : softOnly ? "REHEARSAL: a software TPM, every other check passed" : refused.join("; ").slice(0, 300));
// the key is taken from the judged evidence only: check 6 and the quote's PCR digest tied it to this boot
const evidence = JSON.parse(Buffer.from(r.frame.rad.body, "base64").toString("utf8"));
const hostKey = host.admissible ? Buffer.from(host.boot.hostKey, "hex") : softOnly ? Buffer.from(evidence.hostKey, "base64") : null;
step(!!hostKey, "the attach names this boot's host key", hostKey ? hostKey.toString("hex").slice(0, 16) + "..." : "");

const m = /ENCLAVE-REPORT ([0-9a-f]{480})/.exec(fs.readFileSync(opt("--result"), "utf8"));
const report = m ? Buffer.from(m[1], "hex") : null;
step(!!report, "the guest printed a report");
const v = report && hostKey ? verifyLinuxHostReport(report, hostKey) : { ok: false, reason: "nothing to verify" };
step(v.ok, "the report is signed by that host key", v.ok ? "" : v.reason);
if (v.ok) {
  const launch = linuxHostLaunchDigest({ kernelSha256: sha(fs.readFileSync(opt("--kernel"))), initrdSha256: sha(fs.readFileSync(opt("--initrd"))), cmdlineSha256: sha(Buffer.from(fs.readFileSync(opt("--cmdline"), "utf8").replace(/\n+$/, ""), "utf8")) }).toString("hex");
  step(v.launch === launch, "its launch digest is the kernel, initrd and command line handed to the host", v.launch === launch ? launch.slice(0, 16) + "..." : `report ${v.launch}, expected ${launch}`);
  step("0x" + v.deployment === opt("--deployment"), "its deployment is the one named at launch");
  step(v.data.toString("hex") === opt("--data"), "its 64 bytes are the ones the guest was told to ask for");
  // and under no other boot's key
  const other = verifyLinuxHostReport(report, sha(hostKey));
  step(!other.ok, "the same report under another key is refused", other.reason || "");
}
console.log(bad ? `NOT PROVEN: ${bad} step(s) refused` : `PROVEN: a guest's report verifies under the attached host's key${softOnly ? " (rehearsal on a software TPM)" : ""}`);
process.exit(bad ? 1 : 0);
