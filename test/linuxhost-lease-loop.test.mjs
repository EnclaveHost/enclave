// A Linux host's lease loop (network/linuxhost-lease-loop.mjs) against a stand-in ledger: what it takes, what it
// refuses without spending gas, and that a lease is never kept for a guest that is not running.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LinuxHostLeases, linuxHostOptInRefusal, LINUXHOST_BACKEND } from "../network/linuxhost-lease-loop.mjs";
import { SNP_VM_RUNTIME } from "../network/snp-vm-app.mjs";
import { claimPolicy } from "../windows/node/chain.mjs";

const ME = "0x" + "11".repeat(32), OTHER = "0x" + "22".repeat(32), OWNER = "0x" + "aa".repeat(20), STRANGER = "0x" + "bb".repeat(20);
const OPT = JSON.stringify({ isolation: { require: LINUXHOST_BACKEND } });
const CONFIG = JSON.stringify({ runtime: SNP_VM_RUNTIME, image: { rootHash: "ab".repeat(32), cmdlineSha256: "cd".repeat(32), manifest: { cid: "b" + "a".repeat(40), sha256: "ef".repeat(32), bytes: 100 } },
  linuxHost: { launch: [{ launchDigest: "12".repeat(32), guestSvn: 1 }] } });
const dep = (n, over = {}) => ({ id: "0x" + String(n).padStart(64, "0"), owner: OWNER, appRef: "catalog://0x" + "cc".repeat(32) + "/0", configCid: OPT, gpuMilli: 0, cpuMilli: 100, isPublic: true, active: true,
  createdAt: 1, runner: "0x" + "00".repeat(32), runnerOperator: "0x" + "00".repeat(20), leaseUntil: 0, ...over });

function world(rows, over = {}) {
  const sent = [], guests = new Set(); let clock = 1_000_000_000_000;
  const byId = new Map(rows.map((d) => [d.id, d]));
  const chain = { claimPolicy, allDeployments: async () => [...byId.values()], readDeployment: async (id) => byId.get(id),
    resolveAppRef: async () => ({ config: CONFIG }), claimableBy: async () => true,
    claimDeployment: async (id) => { sent.push(["claim", id]); Object.assign(byId.get(id), { runner: ME, leaseUntil: Math.floor(clock / 1000) + 600 }); },
    renewDeployment: async (id, o) => { if (o.gate()) throw new Error(o.gate()); sent.push(["renew", id]); byId.get(id).leaseUntil += 600; },
    releaseDeployment: async (id) => { sent.push(["release", id]); Object.assign(byId.get(id), { runner: "0x" + "00".repeat(32), leaseUntil: 0 }); },
    renewLeadMs: async (id, f) => f, checkpointBatch: async (items) => { sent.push(["prove", items.map((i) => i.id)]); return [{ ids: items.map((i) => i.id), hash: "0x1" }]; }, ...over.chain };
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-leases-"));
  const leases = new LinuxHostLeases({ chain, enclaveId: ME, stateDir, owners: [OWNER], now: () => clock,
    hostd: async (op, name) => { if (op === "stop") guests.delete(name); return { ok: true, guests: [...guests].map((name) => ({ name })) }; },
    run: over.run || (async ({ deploymentId, frontPort }) => { const name = "a" + deploymentId.slice(2, 18); guests.add(name); return { name, frontPort }; }), ...over.opts });
  return { leases, sent, guests, byId, stateDir, tick: (ms) => { clock += ms; } };
}

test("the backend rule is Enclave Shield's: no requirement or one of Shield's names, never another backend or a TEE", () => {
  for (const raw of ["", "{}", '{"isolation":{}}', OPT, '{"isolation":{"require":"hyperv-partition-per-app"}}', '{"network":{}}']) assert.equal(linuxHostOptInRefusal(raw), null, raw);
  assert.match(linuxHostOptInRefusal('{"isolation":{"require":"snp-guest-per-app"}}'), /requires isolation backend snp-guest-per-app/);
  assert.match(linuxHostOptInRefusal("bafyNotJson"), /not readable JSON/);
  assert.match(linuxHostOptInRefusal(JSON.stringify({ isolation: { require: LINUXHOST_BACKEND, cpuTee: true } })), /requires a TEE/);
  assert.match(linuxHostOptInRefusal('{"isolation":{"gpuTee":true}}'), /requires a TEE/);
});

test("an owner's Shield deployment is claimed, started, routed, renewed and proved", async () => {
  const d = dep(1), w = world([d]);
  await w.leases.tick();
  assert.deepEqual(w.sent, [["claim", d.id]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.stateDir, d.id + ".route.json"), "utf8")), { deploymentId: d.id, appRef: d.appRef, port: 18443 });
  await w.leases.renewDue(); assert.equal(w.sent.length, 1);            // the lease is not near its end
  w.tick(500_000); await w.leases.renewDue();
  assert.deepEqual(w.sent.at(-1), ["renew", d.id]);
  assert.deepEqual((await w.leases.prove())[0].ids, [d.id]);
  await w.leases.tick(); assert.equal(w.sent.filter((s) => s[0] === "claim").length, 1);   // running: not claimed twice
});

test("nothing is claimed for another backend, for a stranger in owner-only scope, for another host's lease, or for a version with no Linux host launch", async () => {
  const noLinux = JSON.stringify({ ...JSON.parse(CONFIG), linuxHost: undefined, snp: { measurements: { 2: ["ab".repeat(48)] } } });
  for (const [rows, chain, why] of [
    [[dep(1, { configCid: '{"isolation":{"require":"snp-guest-per-app"}}' })], {}, /requires isolation backend snp-guest-per-app/], [[dep(1, { owner: STRANGER })], {}, /does not serve its owner/],
    [[dep(1)], { resolveAppRef: async () => ({ config: noLinux }) }, /lists no Linux host launch/], [[dep(1)], { claimableBy: async () => false }, /will not let this host claim/]]) {
    const w = world(rows, { chain }); await w.leases.tick();
    assert.deepEqual(w.sent, []); assert.match(w.leases.refused.get(rows[0].id).reason, why);
  }
  const w = world([dep(1, { runner: OTHER, leaseUntil: 2_000_000_000 })]); await w.leases.tick();
  assert.deepEqual(w.sent, []); assert.equal(w.leases.refused.size, 0);
  // the market: a stranger's public deployment with the opt-in, once the catalog owner approved the version
  const rows = () => [dep(1, { owner: STRANGER }), dep(2, { owner: STRANGER, isPublic: false })], market = { scope: "market", slots: 2 };
  const pending = world(rows(), { opts: market }); await pending.leases.tick();
  assert.deepEqual(pending.sent, []); assert.match(pending.leases.refused.get(dep(1).id).reason, /awaiting the catalog owner's approval/);
  const m = world(rows(), { opts: market, chain: { resolveAppRef: async () => ({ config: CONFIG, approval: 1 }) } }); await m.leases.tick();
  assert.deepEqual(m.sent, [["claim", dep(1).id]]);
});

test("a lease is never kept for a guest that is not running", async () => {
  const d = dep(1);
  let w = world([d], { run: async () => { throw new Error("not admitted: whole-VM guest proof refused: another launch"); } });
  await w.leases.tick();
  assert.deepEqual(w.sent, [["claim", d.id], ["release", d.id]]);
  assert.equal(fs.existsSync(path.join(w.stateDir, d.id + ".route.json")), false);
  await w.leases.tick(); assert.equal(w.sent.length, 2);                 // not tried again at once
  w = world([dep(1)]); await w.leases.tick(); w.guests.clear(); await w.leases.renewDue();
  assert.deepEqual(w.sent, [["claim", d.id], ["release", d.id]]);
  assert.deepEqual(await w.leases.prove(), []);
  w = world([dep(1)]); await w.leases.tick(); w.byId.get(d.id).configCid = '{"isolation":{"require":"snp-guest-per-app"}}'; await w.leases.renewDue();   // the owner now requires another backend
  assert.deepEqual(w.sent.at(-1), ["release", d.id]); assert.equal(w.guests.size, 0);
});

test("one slot holds one guest", async () => {
  const w = world([dep(1), dep(2)]); await w.leases.tick();
  assert.deepEqual(w.sent, [["claim", dep(1).id]]);
});

test("the owner's hosting settings: only https gateways, owner-only unless the market is named, bounded numbers", async () => {
  const { parseAppsConf } = await import("../linux/host/leased.mjs");
  assert.deepEqual(parseAppsConf(""), { cpuPricePerSec6: 12, gateways: [], directories: [], checkers: [], rpc: [], scope: "owner-only", slots: 1, maxBytes: 2048 * 1048576, memoryMiB: 1024, cpus: 2 });
  const c = parseAppsConf("gateways=https://gw.example/ipfs/,http://plain.example/ipfs/,https://other.example:8443/\nscope=market\nslots=99\nmemory-mib=4096\n");
  assert.deepEqual(c.gateways, ["https://gw.example/ipfs/", "https://other.example:8443/"]);
  assert.equal(c.scope, "market"); assert.equal(c.slots, 16); assert.equal(c.memoryMiB, 4096);
  assert.equal(parseAppsConf("scope=everyone\n").scope, "owner-only");
});

test("Shield is one tier: a deployment that names no backend, or names Shield's ledger name, is taken here too", async () => {
  for (const configCid of ["", "{}", '{"isolation":{"require":"hyperv-partition-per-app"}}']) {
    const d = dep(1, { configCid }), w = world([d]); await w.leases.tick();
    assert.deepEqual(w.sent, [["claim", d.id]], configCid);
  }
});
