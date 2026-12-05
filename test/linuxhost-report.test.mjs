// The Linux host's report for a guest it runs, and the whole-VM document judged against it (lab: stage 3 of
// docs/design/linux-shield-host.md).
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, createHash } from "node:crypto";
import { signLinuxHostReport, verifyLinuxHostReport, linuxHostLaunchDigest, LINUXHOST_REPORT_BYTES } from "../relay/linuxhost-report.mjs";
import { judgeLinuxHostVmReport, linuxHostVmUserData, validLinuxHostLaunch, LINUXHOST_VM_FORMAT } from "../network/linuxhost-vm-app.mjs";

const sha = (x) => createHash("sha256").update(x).digest();
const boot = () => { const k = generateKeyPairSync("ed25519"); return { privateKey: k.privateKey, publicKey: k.publicKey.export({ type: "spki", format: "der" }).subarray(-32) }; };
const A = boot(), B = boot();
const LAUNCH = linuxHostLaunchDigest({ kernelSha256: sha("kernel"), initrdSha256: sha("initrd"), cmdlineSha256: sha("console=ttyS0") });
const DEPLOYMENT = "0x" + sha("deployment").toString("hex");
const spki = randomBytes(44), nonce = randomBytes(32);
const report = (o = {}, k = A) => signLinuxHostReport({ launch: LAUNCH, deployment: Buffer.from(DEPLOYMENT.slice(2), "hex"), data: linuxHostVmUserData(spki, nonce), guestSvn: 3, ...o }, k.privateKey, k.publicKey);
const doc = (r) => ({ format: LINUXHOST_VM_FORMAT, report: r.toString("base64") });
const launch = [{ launchDigest: LAUNCH.toString("hex"), guestSvn: 3 }];
const judge = (d, o = {}) => judgeLinuxHostVmReport(d, spki, nonce, { deploymentId: DEPLOYMENT, launch, hostKey: A.publicKey, ...o });

test("a report verifies under the host key of its boot, and under no other", () => {
  const r = report(); assert.equal(r.length, LINUXHOST_REPORT_BYTES);
  const v = verifyLinuxHostReport(r, A.publicKey);
  assert.equal(v.ok, true); assert.equal(v.launch, LAUNCH.toString("hex")); assert.equal("0x" + v.deployment, DEPLOYMENT); assert.equal(v.guestSvn, 3);
  assert.match(verifyLinuxHostReport(r, B.publicKey).reason, /another boot/);
  // another boot's key signing a report that claims this boot's key id
  const forged = Buffer.from(report({}, B)); r.copy(forged, 136, 136, 168);
  assert.match(verifyLinuxHostReport(forged, A.publicKey).reason, /signature/);
  for (const i of [9, 41, 73, 169, 200]) { const t = Buffer.from(r); t[i] ^= 1; assert.equal(verifyLinuxHostReport(t, A.publicKey).ok, false, `byte ${i}`); }
  assert.equal(verifyLinuxHostReport(r.subarray(1), A.publicKey).ok, false);
  assert.equal(verifyLinuxHostReport(r, null).ok, false);
});

test("the launch digest names the kernel, the initrd and the command line, each", () => {
  const base = { kernelSha256: sha("kernel"), initrdSha256: sha("initrd"), cmdlineSha256: sha("console=ttyS0") };
  for (const k of Object.keys(base)) assert.notDeepEqual(linuxHostLaunchDigest({ ...base, [k]: sha("other") }), LAUNCH);
  assert.throws(() => linuxHostLaunchDigest({ ...base, initrdSha256: Buffer.alloc(31) }));
});

test("a whole-VM document: listed launch, this deployment, this connection, an SVN not below the version's", () => {
  assert.deepEqual(judge(doc(report())), { ok: true, measurement: LAUNCH.toString("hex"), guestSvn: 3 });
  assert.match(judge(doc(report()), { hostKey: B.publicKey }).reason, /another boot/);
  assert.match(judge(doc(report({ deployment: sha("another") }))).reason, /another deployment/);
  assert.match(judge(doc(report({ data: linuxHostVmUserData(spki, randomBytes(32)) }))).reason, /connection and nonce/);
  assert.match(judge(doc(report({ launch: sha("another image") }))).reason, /not one the version lists/);
  assert.match(judge(doc(report({ guestSvn: 2 }))).reason, /SVN below/);
  assert.equal(judge(doc(report({ guestSvn: 4 }))).ok, true);
  assert.match(judge({ format: "shield-vm-v1", report: report().toString("base64") }).reason, /not a Linux host/);
  assert.match(judge(doc(report()), { deploymentId: "0x" + "0".repeat(64) }).reason, /named deployment/);
  assert.match(judge(doc(report()), { launch: [] }).reason, /no Linux host launch/);
  assert.equal(judge({ format: LINUXHOST_VM_FORMAT, report: "!!" }).ok, false);
});

test("a version's launch list is strict", () => {
  assert.equal(validLinuxHostLaunch(launch), true);
  for (const bad of [[], [{ launchDigest: "x", guestSvn: 0 }], [launch[0], launch[0]], [{ ...launch[0], extra: 1 }], [{ launchDigest: launch[0].launchDigest }], null]) assert.equal(validLinuxHostLaunch(bad), false);
});
