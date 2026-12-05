// linux/host/lab-guest-proof.mjs - the stage 3 chain judged from what a host image left behind (LAB):
//   the attach record (frame.json, from the image's self-test)  ->  the boot's host key  ->  a tenant guest's report
//   node linux/host/lab-guest-proof.mjs --frame FRAME.json --expect-nonce HEX --image IMAGE[:KERNEL] [--roots CA.pem]
//        --result tenant-result.txt --kernel FILE --initrd FILE --cmdline FILE --deployment 0xHEX --data HEX128
//        [--software-tpm]
//   or, for an app image with the platform's front (isolation/vmboot):
//        ... --front tenant-front.json --version VERSION.json --deployment 0xHEX --front-nonce HEX [--software-tpm]
//   where tenant-front.json is what the host's probe saved ({spki, nonce, document}) and VERSION.json is
//   isolation/vmboot/version_config.py's output for the image. The document is then judged as a host's agent would
//   (network/linuxhost-vm-app.mjs): a listed launch, this deployment, this connection's key and this nonce.
// It re-judges the host's attach as the relay would, takes the host key from that verdict and nowhere else, checks the
// report under it, and compares what the report says with what the tester handed the host: the launch digest of
// these three files, this deployment, these 64 bytes. --software-tpm accepts a host whose ONLY refusal is that its
// TPM is not an on-die one (a VM rehearsal), and says so. Exits 0 only when every step holds.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { verifyLinuxHostEvidence } from "../../relay/linuxhost-verify.mjs";
import { verifyLinuxHostReport, linuxHostLaunchDigest } from "../../relay/linuxhost-report.mjs";
import { VBS_DEFAULT_EK_ROOTS } from "../../relay/vbs-policy.mjs";
import { judgeLinuxHostVmReport, verifyLinuxHostVmProof } from "../../network/linuxhost-vm-app.mjs";
import { snpVmExpectation } from "../../network/snp-vm-app.mjs";

const args = process.argv.slice(2), opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; }, has = (k) => args.includes(k);
const sha = (b) => createHash("sha256").update(b).digest();
let bad = 0; const step = (ok, name, detail = "") => { console.log(`${ok ? "pass  " : "REFUSE"} ${name}${detail ? `  [${detail}]` : ""}`); if (!ok) bad++; return ok; };

const r = JSON.parse(fs.readFileSync(opt("--frame"), "utf8")), b = (k, enc) => Buffer.from(r[k], enc);
step(r.nonce === opt("--expect-nonce"), "the attach record used the nonce drawn before that boot");
const session = { evidence: JSON.parse(Buffer.from(r.frame.rad.body, "base64").toString("utf8")), nonce: b("nonce", "hex"), transportKeySpki: b("spki", "base64"), expectedCredential: b("credential", "hex"), mintedFor: { ekCert: b("ekCert", "base64"), aikName: b("aikName", "hex") } };
const policy = { ekRoots: fs.readFileSync(opt("--roots") || VBS_DEFAULT_EK_ROOTS, "utf8"), images: [opt("--image")] };
const host = verifyLinuxHostEvidence({ evidence: JSON.parse(Buffer.from(r.frame.rad.body, "base64").toString("utf8")), nonce: b("nonce", "hex"), transportKeySpki: b("spki", "base64"), expectedCredential: b("credential", "hex"), mintedFor: { ekCert: b("ekCert", "base64"), aikName: b("aikName", "hex") } },
                                    { ekRoots: fs.readFileSync(opt("--roots") || VBS_DEFAULT_EK_ROOTS, "utf8"), images: [opt("--image")] });
const refused = host.checks.filter((c) => !c.ok).map((c) => c.name);
const softOnly = has("--software-tpm") && refused.length === 1 && /on-die firmware TPM/.test(refused[0]);
step(host.admissible || softOnly, "the host's attach is admissible", host.admissible ? `${host.checks.length} checks` : softOnly ? "REHEARSAL: a software TPM, every other check passed" : refused.join("; ").slice(0, 300));
// the key is taken from the judged evidence only: check 6 and the quote's PCR digest tied it to this boot
const evidence = JSON.parse(Buffer.from(r.frame.rad.body, "base64").toString("utf8"));
const hostKey = host.admissible ? Buffer.from(host.boot.hostKey, "hex") : softOnly ? Buffer.from(evidence.hostKey, "base64") : null;
step(!!hostKey, "the attach names this boot's host key", hostKey ? hostKey.toString("hex").slice(0, 16) + "..." : "");

if (opt("--front")) {
  const fr = JSON.parse(fs.readFileSync(opt("--front"), "utf8")), expected = snpVmExpectation(fs.readFileSync(opt("--version"), "utf8"));
  const spki = Buffer.from(fr.spki, "base64"), nonce = Buffer.from(fr.nonce, "hex"), deploymentId = opt("--deployment");
  step(fr.nonce === opt("--front-nonce"), "the front was asked with the nonce drawn before that boot");
  step(!!fr.document && fr.document.format === "linux-host-vm-v1", "the app's front gave a Linux host document", fr.document ? `platform ${fr.document.platform}, app ${String(fr.document.appSha256 || "").slice(0, 16)}...` : fr.status);
  step(!!expected?.linuxHost, "the version lists a Linux host launch", expected?.linuxHost ? `${expected.linuxHost[0].launchDigest.slice(0, 16)}... at SVN ${expected.linuxHost[0].guestSvn}` : "");
  const j = hostKey ? judgeLinuxHostVmReport(fr.document, spki, nonce, { deploymentId, expected, hostKey }) : { ok: false, reason: "no host key" };
  step(j.ok, "the document: signed by that host key, a listed launch, this deployment, this connection's key and nonce", j.ok ? `launch ${j.measurement.slice(0, 16)}..., SVN ${j.guestSvn}` : j.reason);
  step(fr.document?.appSha256 === expected?.appSha256, "the front names the version's app image");
  if (host.admissible) { const v = verifyLinuxHostVmProof(fr.document, spki, nonce, { deploymentId, expected, hostSession: session, policy }); step(v.ok, "the same through the agent's whole check (attach and document together)", v.ok ? "" : v.reason); }
  for (const [what, bent] of [["another deployment", { deploymentId: "0x" + "11".repeat(32) }], ["another nonce", { nonce: sha(nonce) }], ["another connection's key", { spki: Buffer.concat([spki.subarray(0, spki.length - 1), Buffer.from([spki[spki.length - 1] ^ 1])]) }], ["another boot's key", { hostKey: hostKey && sha(hostKey) }]]) {
    const o = { deploymentId, expected, hostKey, ...bent }, x = judgeLinuxHostVmReport(fr.document, bent.spki || spki, bent.nonce || nonce, o);
    step(!x.ok, `refused for ${what}`, x.reason || "");
  }
  console.log(bad ? `NOT PROVEN: ${bad} step(s) refused` : `PROVEN: a real app image's front, started by this host, is vouched for by the attached host's key${softOnly ? " (rehearsal on a software TPM)" : ""}`);
  process.exit(bad ? 1 : 0);
}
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
