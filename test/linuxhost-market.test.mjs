// The Linux Shield host's tenant lane (relay/linuxhost-market.mjs): off unless switched on, capacity from the relay's own
// verdicts, and each app served only on a fresh report under the attached boot's host key, for a deployment that names
// the backend.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, createHash } from "node:crypto";
import { signLinuxHostReport, linuxHostLaunchDigest } from "../relay/linuxhost-report.mjs";
import { linuxHostVmUserData, LINUXHOST_VM_FORMAT } from "../network/linuxhost-vm-app.mjs";
import { createLinuxHostMarket, linuxHostMarketRefusal, linuxHostTransient, LINUXHOST_MARKET_BACKEND } from "../relay/linuxhost-market.mjs";

const sha = (x) => createHash("sha256").update(x).digest();
const boot = () => { const k = generateKeyPairSync("ed25519"); return { privateKey: k.privateKey, publicKey: k.publicKey.export({ type: "spki", format: "der" }).subarray(-32) }; };
const A = boot(), B = boot();
const LAUNCH = linuxHostLaunchDigest({ kernelSha256: sha("kernel"), initrdSha256: sha("initrd"), cmdlineSha256: sha("console=ttyS0") });
const HOST = "0x" + "a1".repeat(32), OTHER = "0x" + "b2".repeat(32), APP = "0x" + "c3".repeat(32), OPERATOR = "0x" + "d4".repeat(20);
const ENV = JSON.stringify({ isolation: { require: LINUXHOST_MARKET_BACKEND } });
const VERSION = JSON.stringify({ runtime: "sev-snp-vm", image: { rootHash: "ef".repeat(32) }, linuxHost: { launch: [{ launchDigest: LAUNCH.toString("hex"), guestSvn: 2 }] } });
const id = (n) => "0x" + String(n).padStart(64, "0");

function world({ enabled = true, key = A, scope = "market", operator = OPERATOR, versionConfig = VERSION, approved = true } = {}) {
  let t = 1_800_000_000_000;
  const w = { now: () => t, tick: (ms) => { t += ms; }, logs: [], asked: 0, guestKey: key, guestSvn: 2, tls: randomBytes(44), keyFp: "f1".repeat(32), hostKey: A.publicKey.toString("hex"), fail: null,
    rows: new Map(), tamper: null };
  w.dep = (n, o = {}) => { const d = { id: id(n), runner: HOST, appRef: `catalog://${APP}/1`, configCid: ENV, isPublic: true, cpuMilli: 1000, gpuMilli: 0, active: true,
    owner: "0x" + "e5".repeat(20), leaseUntil: Math.floor(t / 1000) + 3600, ...o }; w.rows.set(d.id, d); return d; };
  w.row = { name: "box", tunnel: true, mode: "linux-host", id: HOST, ownerOnly: true, operator, availability: { scope } };
  const hub = {
    // as relay/tunnel.js info() answers for a Linux host: no operator field (that is the row's)
    info: (name) => (name === "box" ? { name, mode: "linux-host", keyFp: w.keyFp, linuxHost: { boot: { hostKey: w.hostKey } } } : null),
    fetchJson: async (_origin, path) => {
      w.asked++;
      if (w.fail) throw new Error(w.fail);
      const q = new URL("http://x" + path).searchParams, nonce = Buffer.from(q.get("nonce"), "hex");
      let dep = Buffer.from(q.get("deployment").slice(2), "hex"); if (w.tamper === "deployment") dep = sha("another");
      const report = signLinuxHostReport({ launch: w.tamper === "launch" ? sha("another image") : LAUNCH, deployment: dep,
        data: linuxHostVmUserData(w.tamper === "tls" ? randomBytes(44) : w.tls, nonce), guestSvn: w.guestSvn }, w.guestKey.privateKey, w.guestKey.publicKey);
      return { spki: w.tls.toString("base64"), document: { format: LINUXHOST_VM_FORMAT, report: report.toString("base64") } };
    },
  };
  // versionRefusal's reading of a listed, approved version (relay/measurement-predict.mjs)
  const readCatalog = async () => ({ app: { active: true }, version: { cid: "bafkreitest", config: versionConfig, yanked: false, approval: approved ? 1 : 0 } });
  w.market = createLinuxHostMarket({ hub, enabled, confirmRow: async (i) => { const d = w.rows.get(i); if (!d) throw new Error("the ledger holds no such deployment"); return { ...d }; },
    readCatalog, now: w.now, log: (m) => w.logs.push(m) });
  return w;
}

test("off by default: no capacity, no app, nothing asked of the host", async () => {
  const w = world({ enabled: false }), d = w.dep(1);
  assert.equal(w.market.enabled, false); assert.equal(w.market.eligible(w.row), false);
  assert.equal((await w.market.certificate(w.row, d)).ok, false);
  await w.market.refresh([w.row], [d]);
  assert.equal(w.asked, 0); assert.equal(w.market.servesUntil(w.row, d), 0); assert.deepEqual(w.market.served(w.row, [d]), []);
});

test("capacity is the relay's verdicts: a verified host key, a registered operator's signature, and the operator's opening", () => {
  const w = world(); assert.equal(w.market.eligible(w.row), true);
  assert.equal(world({ scope: "owner-only" }).market.eligible({ ...w.row, availability: { scope: "owner-only" } }), false);
  const noOp = world({ operator: null }); assert.equal(noOp.market.eligible(noOp.row), false);
  for (const bad of [{ mode: "hv-node" }, { tunnel: false }, { id: "0x12" }, { availability: {} }, { ownerOnly: false }, { operator: "" }]) assert.equal(w.market.eligible({ ...w.row, ...bad }), false, JSON.stringify(bad));
  w.hostKey = ""; assert.equal(w.market.eligible(w.row), false, "no host key from the attach");
});

test("the options: public, active, CPU only, the backend named in so many words, no TEE", () => {
  const w = world(), ok = w.dep(1);
  assert.equal(linuxHostMarketRefusal(ok), null);
  for (const [o, re] of [[{ configCid: "" }, /does not name/], [{ configCid: "{}" }, /does not name/], [{ configCid: '{"isolation":{}}' }, /does not name/],
    [{ configCid: '{"isolation":{"require":"hyperv-partition-per-app"}}' }, /does not name/], [{ configCid: '{"isolation":{"require":"snp-guest-per-app"}}' }, /does not name/],
    [{ configCid: '{"isolation":{"require":"linux-host-vm","cpuTee":true}}' }, /TEE/], [{ configCid: '{"isolation":{"require":"linux-host-vm","other":1}}' }, /does not name/],
    [{ configCid: "not json" }, /not JSON/], [{ isPublic: false }, /public/], [{ active: false }, /not active/], [{ gpuMilli: 1001 }, /at most one whole card/],
    [{ gpuMilli: 2.5 }, /at most one whole card/], [{ gpuMilli: -1 }, /at most one whole card/]])
    assert.match(linuxHostMarketRefusal({ ...ok, ...o }), re, JSON.stringify(o));
  // a share of a card, up to one whole card: the host claims it only when one of its cards has the share left
  for (const g of [1, 250, 1000]) assert.equal(linuxHostMarketRefusal({ ...ok, gpuMilli: g }), null, String(g));
});

test("an app is served on its own fresh report, for its lease and no longer than the verdict", async () => {
  const w = world(), d = w.dep(1);
  assert.equal(w.market.servesUntil(w.row, d), 0); assert.equal(w.market.pending(w.row, d), true);
  const r = await w.market.certificate(w.row, d);
  assert.equal(r.ok, true); assert.equal(r.spkiSha256, sha(w.tls).toString("hex"));
  assert.equal(w.market.pending(w.row, d), false);
  assert.equal(w.market.servesUntil(w.row, d), Math.floor(w.now() / 1000) + 600);
  const s = w.market.served(w.row, [d]); assert.equal(s.length, 1); assert.equal(s[0].keySha256, r.spkiSha256); assert.equal(s[0].launch, LAUNCH.toString("hex"));
  // a certificate only for the evidenced key
  assert.match((await w.market.certificate(w.row, d, "00".repeat(32))).reason, /certificate key differs/);
  assert.equal(w.market.servesUntil(w.row, d), 0, "a refusal that is about the app revokes the verdict");
  assert.equal((await w.market.certificate(w.row, d, sha(w.tls).toString("hex"))).ok, true);
  // a short lease bounds it; a changed record, another runner or a re-attach end it
  assert.equal(w.market.servesUntil(w.row, { ...d, leaseUntil: Math.floor(w.now() / 1000) + 60 }), Math.floor(w.now() / 1000) + 60);
  assert.equal(w.market.servesUntil(w.row, { ...d, cpuMilli: 2000 }), 0);
  assert.equal(w.market.servesUntil(w.row, { ...d, configCid: "{}" }), 0);
  assert.equal(w.market.servesUntil({ ...w.row, id: OTHER }, d), 0);
  w.keyFp = "f2".repeat(32); assert.equal(w.market.servesUntil(w.row, d), 0, "the host attached again");
  w.keyFp = "f1".repeat(32); w.tick(601_000); assert.equal(w.market.servesUntil(w.row, d), 0, "the verdict lapsed");
});

test("one list for every Shield host: a version that lists this host's boot in shield.launch is served the same way", async () => {
  const entry = { launchDigest: LAUNCH.toString("hex"), guestSvn: 2 }, base = { runtime: "sev-snp-vm", image: { rootHash: "ef".repeat(32) } };
  for (const shield of [{ launch: [entry] }, { launch: [{ bootDigest: "cd".repeat(32), guestSvn: 1 }, entry] }]) {
    const w = world({ versionConfig: JSON.stringify({ ...base, shield }) }), d = w.dep(1);
    const r = await w.market.certificate(w.row, d);
    assert.equal(r.ok, true, r.reason); assert.equal(w.market.served(w.row, [d])[0].launch, LAUNCH.toString("hex"));
  }
  // listed in both places: refused, not guessed at
  const w = world({ versionConfig: JSON.stringify({ ...base, shield: { launch: [entry] }, linuxHost: { launch: [entry] } }) }), d = w.dep(1);
  assert.match((await w.market.certificate(w.row, d)).reason, /twice/); assert.equal(w.asked, 0);
});

test("refused: another boot's key, another deployment, another launch, another connection, an SVN below the version's", async () => {
  for (const [set, re] of [[(w) => { w.guestKey = B; }, /another boot/], [(w) => { w.tamper = "deployment"; }, /another deployment/], [(w) => { w.tamper = "launch"; }, /not one the version lists/],
    [(w) => { w.tamper = "tls"; }, /connection and nonce/], [(w) => { w.guestSvn = 1; }, /SVN below/]]) {
    const w = world(), d = w.dep(1); set(w);
    const r = await w.market.certificate(w.row, d);
    assert.equal(r.ok, false); assert.match(r.reason, re); assert.equal(w.market.servesUntil(w.row, d), 0);
  }
});

test("refused before the host is asked: options, lease, a version with no Linux host launch or not approved", async () => {
  let w = world(); let d = w.dep(1, { configCid: "{}" });
  assert.match((await w.market.certificate(w.row, d)).reason, /does not name/); assert.equal(w.asked, 0);
  w = world(); d = w.dep(1, { runner: OTHER });
  assert.match((await w.market.certificate(w.row, d)).reason, /not leased to this host/); assert.equal(w.asked, 0);
  w = world({ versionConfig: JSON.stringify({ runtime: "sev-snp-vm", image: { rootHash: "ef".repeat(32) }, snp: { measurements: { 2: "ab".repeat(48) } } }) }); d = w.dep(1);
  assert.match((await w.market.certificate(w.row, d)).reason, /no Enclave Shield launch for a Linux host/); assert.equal(w.asked, 0);
  // a Shield list that holds only the Hyper-V boot form is no launch for this host either; a malformed one is refused
  w = world({ versionConfig: JSON.stringify({ runtime: "sev-snp-vm", image: { rootHash: "ef".repeat(32) }, shield: { launch: [{ bootDigest: "cd".repeat(32), guestSvn: 1 }] } }) }); d = w.dep(1);
  assert.match((await w.market.certificate(w.row, d)).reason, /no Enclave Shield launch for a Linux host/); assert.equal(w.asked, 0);
  w = world({ versionConfig: JSON.stringify({ runtime: "sev-snp-vm", image: { rootHash: "ef".repeat(32) }, shield: { launch: [{ guestSvn: 1 }] } }) }); d = w.dep(1);
  assert.match((await w.market.certificate(w.row, d)).reason, /malformed/); assert.equal(w.asked, 0);
  w = world({ approved: false }); d = w.dep(1);
  assert.equal((await w.market.certificate(w.row, d)).ok, false); assert.equal(w.asked, 0);
});

test("a failure that says nothing about the app leaves the verdict to lapse; the refresh pass renews and revokes", async () => {
  const w = world(), d = w.dep(1);
  await w.market.refresh([w.row], [d]);
  const first = w.market.servesUntil(w.row, d); assert.ok(first > 0); assert.equal(w.asked, 1);
  await w.market.refresh([w.row], [d]); assert.equal(w.asked, 1, "not asked again while fresh");
  w.tick(5 * 60_000); w.fail = "tunnel request timeout";
  await w.market.refresh([w.row], [d]);
  assert.equal(w.asked, 2); assert.equal(w.market.servesUntil(w.row, d), first, "kept, not extended");
  assert.equal(linuxHostTransient("tunnel request timeout"), true); assert.equal(linuxHostTransient("the report is for another deployment"), false);
  w.tick(2 * 60_000); w.fail = null; w.tamper = "launch";
  await w.market.refresh([w.row], [d]);
  assert.equal(w.market.servesUntil(w.row, d), 0, "revoked at once");
  assert.ok(w.logs.some((l) => /not one the version lists/.test(l)));
});

test("the relay's wiring (pinned in source): off unless switched on, the owner rule first, the daemons' list, never a claim of exclusion", async () => {
  const fs = await import("node:fs"), src = fs.readFileSync(new URL("../relay/api-relay.js", import.meta.url), "utf8");
  assert.match(src, /createLinuxHostMarket\(\{ hub: tunnelHub, enabled: process\.env\.LINUXHOST_MARKET === "1", confirmRow,/);
  const serves = src.slice(src.indexOf("function servesDeploymentUntil("), src.indexOf("function ownerRuleUntil("));
  assert.ok(serves.indexOf("ownerRuleUntil(row, d, lease, nowSec)") < serves.indexOf("measuredHostMarket.servesUntil(row, d)"), "an operator's own app is served by the owner rule, as before");
  assert.match(serves, /if \(!isOwnerOnlyRow\(row\) \|\| !d\) return 0;/, "only an owner-only row is routed per deployment");
  assert.match(src, /measuredHostMarket\.eligible\(e\) \? \{ appEvidenceRequired: true, market: "linux-host-vm", protection: "measured-host", operatorExcluded: false,/);
  // the edge daemons splice a linux-host row only by its servesDeployments list (relay/fleet.mjs), which needs ownerOnly kept
  const fleet = fs.readFileSync(new URL("../relay/fleet.mjs", import.meta.url), "utf8");
  assert.match(fleet, /String\(e\.mode \|\| ""\) === "linux-host" && e\.ownerOnly === true/);
  assert.match(fleet, /e\.eligible === true && e\.appEvidenceRequired !== true && \/\^0x/, "a row that needs app evidence is never dialed as a whole");
  // certificates: the owner rule as before, anything else only on the lane's verdict for that key
  const cert = src.slice(src.indexOf("verifyAppCertificate: (epId, d, spki)"), src.indexOf("ownerServesDeployment: (epId, d)"));
  assert.match(cert, /ownerRuleUntil\(row, d, lease, now\) > 0\)\s*\n\s*return \{ ok: true, spkiSha256: spki \};\s*\n\s*return measuredHostMarket\.certificate\(row, d, spki\);/);
  // the host: another owner's deployment only by name; it says it claims only when opened
  const loop = fs.readFileSync(new URL("../network/linuxhost-lease-loop.mjs", import.meta.url), "utf8");
  assert.match(loop, /if \(asked !== LINUXHOST_BACKEND\) return \{ refusal:/);
});
