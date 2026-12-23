// A Linux host starts an app from its version (network/linuxhost-app-runner.mjs): what is fetched is checked against
// the version before anything starts, the host service's answer is checked again, and only a report admits the guest.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runLinuxHostApp, linuxHostPlan, launchOfImage, guestNameFor } from "../network/linuxhost-app-runner.mjs";
import { linuxHostLaunchDigest } from "../relay/linuxhost-report.mjs";
import { SNP_VM_RUNTIME } from "../network/snp-vm-app.mjs";

const sha = (b) => createHash("sha256").update(b).digest(), hex = (b) => sha(b).toString("hex");
const cidOf = (b) => "b" + hex(b).replace(/[^a-z2-7]/g, "a").slice(0, 40);
const DEP = "0x" + "5a".repeat(32);

function world({ cmdline = "console=ttyS0 panic=-1 enclave.root=" + "1".repeat(64), listOther = false } = {}) {
  const files = { "vmlinuz": Buffer.from("a kernel"), "initrd.img": Buffer.from("an initrd"), "root.img": Buffer.from("a root"), "root.verity": Buffer.from("a hash tree") };
  const rootHash = hex(Buffer.from("root hash")), store = new Map();
  const ref = (b) => { store.set(cidOf(b), b); return { cid: cidOf(b), sha256: hex(b), bytes: b.length }; };
  const manifest = Buffer.from(JSON.stringify({ rootHash, cmdline, artifacts: Object.fromEntries(Object.entries(files).map(([n, b]) => [n, ref(b)])) }));
  const launchDigest = linuxHostLaunchDigest({ kernelSha256: sha(files.vmlinuz), initrdSha256: sha(files["initrd.img"]), cmdlineSha256: sha(Buffer.from(cmdline)) }).toString("hex");
  const versionConfig = JSON.stringify({ runtime: SNP_VM_RUNTIME, image: { rootHash, cmdlineSha256: hex(Buffer.from(cmdline)), manifest: ref(manifest) },
    linuxHost: { launch: [{ launchDigest: listOther ? hex(Buffer.from("another launch")) : launchDigest, guestSvn: 3 }] } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-runner-")), calls = [];
  const fetch = async (url) => { const b = store.get(String(url).split("/").pop()); return b ? new Response(b) : new Response("no", { status: 404 }); };
  const opts = (over = {}) => ({ deploymentId: DEP, versionConfig, frontPort: 18443, imageDir: path.join(dir, "images"), guestsDir: path.join(dir, "guests"),
    gateways: ["https://gateway.test/ipfs/"], maxBytes: 1 << 20, fetch, policy: { ekRoots: "roots", images: ["i"] }, hostProof: { get: async () => ({ session: true }) },
    hostd: async (op, name) => { calls.push([op, name]); return op === "launch" ? { ok: true, launch: launchDigest } : { ok: true }; },
    probe: async (p) => { calls.push(["probe", p.linuxHostVm.hostSession.session, p.deploymentId]); return { verified: true, ready: true, spkiSha256: "k" }; },
    sleep: async () => {}, waitMs: 50, ...over });
  return { dir, files, launchDigest, versionConfig, calls, opts, store };
}

test("a listed launch is fetched, started through the host service and admitted on its report", async () => {
  const w = world(), name = guestNameFor(DEP);
  const r = await runLinuxHostApp(w.opts());
  assert.deepEqual(r, { name, launchDigest: w.launchDigest, guestSvn: 3, spkiSha256: "k", frontPort: 18443 });
  assert.deepEqual(w.calls, [["launch", name], ["probe", true, DEP]]);
  const g = path.join(w.dir, "guests", name);
  assert.equal(fs.readFileSync(path.join(g, "kernel"), "utf8"), "a kernel");
  assert.equal(fs.readFileSync(path.join(g, "deployment"), "utf8").trim(), DEP);
  assert.equal(fs.readFileSync(path.join(g, "svn"), "utf8").trim(), "3");
  assert.equal(launchOfImage(path.join(w.dir, "images", JSON.parse(w.versionConfig).image.rootHash)).launchDigest, w.launchDigest);
});

test("a share of a card reaches the host service as the guest's gpu-share file, and a malformed share starts nothing", async () => {
  const w = world(), name = guestNameFor(DEP);
  await runLinuxHostApp({ ...w.opts(), gpu: { card: 7, milli: 500, vramMiB: 8184 } });
  assert.equal(fs.readFileSync(path.join(w.dir, "guests", name, "gpu-share"), "utf8"), "7 500 8184\n");
  const w2 = world();
  for (const bad of [{ card: 16, milli: 500, vramMiB: 1 }, { card: 0, milli: 0, vramMiB: 1 }, { card: 0, milli: 500, vramMiB: 0 }, { card: "0", milli: 500, vramMiB: 1 }])
    await assert.rejects(runLinuxHostApp({ ...w2.opts(), gpu: bad }), /GPU share/, JSON.stringify(bad));
  assert.equal(w2.calls.some((c) => c[0] === "launch"), false);
});

test("nothing starts for a launch the version does not list, or a version with no Linux host launch", async () => {
  const w = world({ listOther: true });
  await assert.rejects(runLinuxHostApp(w.opts()), /is not one the version lists/);
  assert.deepEqual(w.calls, []);
  const c = JSON.parse(world().versionConfig); delete c.linuxHost; c.snp = { measurements: { 2: ["ab".repeat(48)] } };
  assert.throws(() => linuxHostPlan(JSON.stringify(c)), /lists no Enclave Shield launch for a Linux host/);
  assert.throws(() => linuxHostPlan(JSON.stringify({ runtime: "something else" })), /not a whole-VM app/);
});

test("a gateway that serves other bytes starts nothing", async () => {
  const w = world();
  w.store.set(cidOf(w.files.vmlinuz), Buffer.from("b kernel"));
  await assert.rejects(runLinuxHostApp(w.opts()), /no gateway served/);
  assert.deepEqual(w.calls, []);
});

test("a host that cannot prove its boot fetches and starts nothing", async () => {
  const w = world(); let fetched = 0;
  await assert.rejects(runLinuxHostApp(w.opts({ hostProof: { get: async () => { throw new Error("this host's own boot is not admissible: Secure Boot on"); } }, fetch: async () => { fetched++; return new Response("x"); } })), /own boot is not admissible/);
  assert.equal(fetched, 0); assert.deepEqual(w.calls, []);
});

test("the host service's answer must be the launch that was checked; a refused or silent guest is stopped", async () => {
  const name = guestNameFor(DEP);
  let w = world();
  await assert.rejects(runLinuxHostApp(w.opts({ hostd: async (op, n) => { w.calls.push([op, n]); return op === "launch" ? { ok: true, launch: "00".repeat(32) } : { ok: true }; } })), /booted another launch/);
  assert.deepEqual(w.calls, [["launch", name], ["stop", name]]);
  w = world();
  await assert.rejects(runLinuxHostApp(w.opts({ probe: async () => { throw new Error("whole-VM guest proof refused: another deployment"); } })), /not admitted: whole-VM guest proof refused: another deployment/);
  assert.deepEqual(w.calls, [["launch", name], ["stop", name]]);
  assert.equal(fs.existsSync(path.join(w.dir, "guests", name)), false);
  w = world(); let t = 0;
  await assert.rejects(runLinuxHostApp(w.opts({ now: () => (t += 30), probe: async () => { throw new Error("connect ECONNREFUSED"); } })), /not admitted in time: connect ECONNREFUSED/);
  assert.deepEqual(w.calls.at(-1), ["stop", name]);
  w = world();
  await assert.rejects(runLinuxHostApp(w.opts({ hostd: async () => ({ ok: false, error: "not enough free memory for a 1024 MiB guest" }) })), /refused the launch: not enough free memory/);
});
