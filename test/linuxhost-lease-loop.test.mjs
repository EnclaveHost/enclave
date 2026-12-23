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
    [[dep(1)], { resolveAppRef: async () => ({ config: noLinux }) }, /lists no Enclave Shield launch for a Linux host/], [[dep(1)], { claimableBy: async () => false }, /will not let this host claim/]]) {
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
  // another owner's deployment that names no backend, or Shield's other name, is not this host's: only its own name opts in
  const unnamed = () => [dep(1, { owner: STRANGER, configCid: "" }), dep(2, { owner: STRANGER, configCid: '{"isolation":{"require":"hyperv-partition-per-app"}}' }), dep(3, { configCid: "" })];
  const u = world(unnamed(), { opts: { scope: "market", slots: 3 }, chain: { resolveAppRef: async () => ({ config: CONFIG, approval: 1 }) } }); await u.leases.tick();
  assert.deepEqual(u.sent, [["claim", dep(3).id]], "its own operator's unnamed deployment is taken as before");
  for (const n of [1, 2]) assert.match(u.leases.refused.get(dep(n).id).reason, /did not name linux-host-vm/);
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

test("a share of a card: booked on the fullest card it fits, handed to the runner, freed when the guest ends; none left refuses before the claim", async () => {
  const started = [];
  const run = async ({ deploymentId, frontPort, gpu }) => { started.push([deploymentId, gpu ?? null]); return { name: "a" + deploymentId.slice(2, 18), frontPort }; };
  const rows = [dep(1, { gpuMilli: 500 }), dep(2, { gpuMilli: 1000 }), dep(3, { gpuMilli: 500 }), dep(4, { gpuMilli: 250 }), dep(5)];
  const w = world(rows, { run, opts: { slots: 8, cards: [16368, 16368] } });
  await w.leases.tick();
  // half of card 0, then all of card 1, then the other half of card 0 (the fullest card it fits); the fourth fits nowhere
  assert.deepEqual(started.slice(0, 3).map(([, g]) => g), [{ card: 0, milli: 500, vramMiB: 8184 }, { card: 1, milli: 1000, vramMiB: 16368 }, { card: 0, milli: 500, vramMiB: 8184 }]);
  assert.equal(w.sent.some((x) => x[0] === "claim" && x[1] === rows[3].id), false, "no share left: refused before the gas");
  assert.deepEqual(started.at(-1), [rows[4].id, null], "a CPU deployment books no card");
  assert.deepEqual(w.leases.gpuUsedMilli(), [1000, 1000]);
  assert.deepEqual(w.leases.gpuCapacity(), { cardGb: 15.984375, gpuShareFree: 0, cpuShareFree: Infinity });
  // without cards a GPU deployment is refused by the claim policy, and one marked optional runs on cores
  const w2 = world([dep(6, { gpuMilli: 500 }), dep(7, { gpuMilli: 500, configCid: JSON.stringify({ isolation: { require: LINUXHOST_BACKEND }, gpu: { optional: true } }) })], { run, opts: { slots: 4 } });
  await w2.leases.tick();
  assert.deepEqual(w2.sent.map((x) => x[1]), [dep(7).id]);
  assert.deepEqual(started.at(-1), [dep(7).id, null]);
});

test("after a boot the first claim waits until the first gateway answers at all, and not forever", async () => {
  const { gatewayAnswers, parseAppsConf } = await import("../linux/host/leased.mjs");
  let clock = 0, asks = 0; const sleep = async (ms) => { clock += ms; };
  const upAfter = (n) => async () => { asks++; if (asks <= n) throw new Error("fetch failed"); return { status: 404 }; };
  assert.equal(await gatewayAnswers("https://get.example/", { fetchImpl: upAfter(3), now: () => clock, sleep }), true);
  assert.equal(asks, 4, "asked until it answered; a 404 is an answer");
  asks = 0; clock = 0;
  assert.equal(await gatewayAnswers("https://get.example/", { fetchImpl: upAfter(1e9), now: () => clock, sleep, maxMs: 60_000, everyMs: 10_000 }), false);
  assert.ok(asks >= 6 && asks <= 8, "gave up after maxMs");
  assert.equal(parseAppsConf("gpu-cards=10x16368\ngpu-name=AMD Radeon Pro WX 9100\n").gpuName, "AMD Radeon Pro WX 9100");
  assert.equal(parseAppsConf("gpu-name=<b>x</b>\n").gpuName, null);
});

test("a share is given back with its guest", async () => {
  let fail = true;
  const run = async ({ deploymentId, frontPort }) => { if (fail) throw new Error("the image did not boot"); return { name: "a" + deploymentId.slice(2, 18), frontPort }; };
  const w = world([dep(1, { gpuMilli: 1000 })], { run, opts: { cards: [16368] } });
  await w.leases.tick();
  assert.deepEqual(w.leases.gpuUsedMilli(), [0], "a start that failed holds no share");
  assert.ok(w.sent.some((x) => x[0] === "release"));
});

test("a renewal pass while a guest is still starting leaves its lease alone (the NucBox, 12-23: KVM Box released 30 s into its image fetch)", async () => {
  let finish; const gate = new Promise((r) => { finish = r; });
  const w = world([dep(1, { gpuMilli: 500 })], { opts: { cards: [16368] },
    run: async ({ deploymentId, frontPort }) => { await gate; return { name: "a" + deploymentId.slice(2, 18), frontPort }; } });
  const pass = w.leases.tick();
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.leases.gpuUsedMilli(), [500], "the share is booked while it starts");
  w.tick(500_000); await w.leases.renewDue();
  const released = w.sent.some((x) => x[0] === "release");
  finish(); await pass;
  assert.equal(released, false, "not released while starting");
  assert.deepEqual(w.leases.gpuUsedMilli(), [500], "counted once when running");
  assert.equal(w.leases.apps.size, 1);
});

test("one slot holds one guest", async () => {
  const w = world([dep(1), dep(2)]); await w.leases.tick();
  assert.deepEqual(w.sent, [["claim", dep(1).id]]);
});

test("the owner's hosting settings: only https gateways, owner-only unless the market is named, bounded numbers", async () => {
  const { parseAppsConf } = await import("../linux/host/leased.mjs");
  assert.deepEqual(parseAppsConf(""), { cpuPricePerSec6: 1, gpuCards: [], gpuPricePerSec6: 0, gpuName: null, gateways: [], directories: [], checkers: [], rpc: [], scope: "owner-only", slots: 1, maxBytes: 2048 * 1048576, memoryMiB: 1024, cpus: 2 });
  // the cards whose shares are sold: by VRAM, a list or N x size; $0.10 a card-hour unless the owner names a price
  assert.deepEqual([parseAppsConf("gpu-cards=10x16368\n").gpuCards.length, parseAppsConf("gpu-cards=10x16368\n").gpuPricePerSec6], [10, 28]);
  assert.deepEqual(parseAppsConf("gpu-cards=16368,8192\ngpu-price-per-sec6=40\n").gpuCards, [16368, 8192]);
  assert.equal(parseAppsConf("gpu-cards=16368,8192\ngpu-price-per-sec6=40\n").gpuPricePerSec6, 40);
  for (const bad of ["gpu-cards=17x16368", "gpu-cards=0x16368", "gpu-cards=16368,", "gpu-cards=100", "gpu-cards=abc", "gpu-cards=2x99999999"])
    assert.deepEqual([parseAppsConf(bad + "\n").gpuCards, parseAppsConf(bad + "\n").gpuPricePerSec6], [[], 0], bad);
  const c = parseAppsConf("gateways=https://gw.example/ipfs/,http://plain.example/ipfs/,https://other.example:8443/\nscope=market\nslots=99\nmemory-mib=4096\n");
  assert.deepEqual(c.gateways, ["https://gw.example/ipfs/", "https://other.example:8443/"]);
  assert.equal(c.scope, "market"); assert.equal(c.slots, 16); assert.equal(c.memoryMiB, 4096);
  assert.equal(parseAppsConf("scope=everyone\n").scope, "owner-only");
});

test("a host's default price follows what it offers, and the owner's own price wins", async () => {
  const { parseAppsConf, defaultCpuPricePerSec6 } = await import("../linux/host/leased.mjs");
  const { DEFAULT_UNIT_PER_HOUR } = await import("../windows/node/price-guide.mjs");
  // one 2-vCPU, 1 GiB slot: 1 GB x 125 GFLOPS at the guide's unit is under a micro-USDC a second, and the registry takes no zero
  assert.equal(defaultCpuPricePerSec6({ slots: 1, cpus: 2, memoryMiB: 1024 }), 1);
  // four 4-vCPU, 8 GiB slots: 32 GB x 1000 GFLOPS
  const perHour = DEFAULT_UNIT_PER_HOUR.cpu * 32 * 1000;
  assert.equal(defaultCpuPricePerSec6({ slots: 4, cpus: 4, memoryMiB: 8192 }), Math.round(perHour / 3600 * 1e6));
  assert.equal(parseAppsConf("slots=4\ncpus=4\nmemory-mib=8192\n").cpuPricePerSec6, 69);
  assert.equal(parseAppsConf("slots=4\ncpus=4\nmemory-mib=8192\ncpu-price-per-sec6=40\n").cpuPricePerSec6, 40);
});

test("the host's cards as shares: the largest share one card has left, the VRAM left on all, the price of a whole card", async () => {
  const { capacityRecord, availabilityOf, availabilityFromText } = await import("../linux/host/host-capacity.mjs");
  const conf = { slots: 6, cpus: 2, memoryMiB: 8192 }, cards = [16368, 16368, 16368];
  const idle = availabilityOf(capacityRecord(conf, 0, 12, null, { cards, usedMilli: [0, 0, 0], pricePerSec6: 28, device: "AMD Radeon Pro WX 9100" }));
  assert.deepEqual([idle.gpu, idle.cards, idle.cardVramGb, idle.gpuShareFree, idle.usedGpuShare, idle.vramFreeGb, idle.askShieldedPricePerSec6, idle.gpuPool],
    [false, 3, 16, 1, 0, 48, 28, "shares"], "gpu stays false: no card is inside an enclave");
  // the pool the host list draws, as the Windows Shield host reports its card
  assert.deepEqual(idle.shielded, { available: true, pooled: true, cardCount: 3, vramGb: 48, vramBudgetGb: 48, vramFreeGb: 48, vramReservedGb: 0, gpuShareFree: 1, device: "AMD Radeon Pro WX 9100" });
  // two cards full and one half booked: one app may still book half a card, never more
  const busy = availabilityOf(capacityRecord(conf, 3, 12, null, { cards, usedMilli: [1000, 1000, 500] }));
  assert.deepEqual([busy.gpuShareFree, busy.usedGpuShare, busy.vramFreeGb, "askShieldedPricePerSec6" in busy], [0.5, 0.833, 8, false]);
  assert.deepEqual([busy.shielded.vramFreeGb, busy.shielded.vramReservedGb, busy.shielded.gpuShareFree, busy.shielded.device], [8, 40, 0.167, "GPU"]);
  assert.equal(availabilityOf(capacityRecord(conf, 0, 12, null, { cards, usedMilli: [0, 0, 0], device: "<script>" })).shielded.device, "GPU", "a name outside its characters is none");
  assert.equal(availabilityFromText(JSON.stringify(capacityRecord(conf, 0, 12, null, { cards, usedMilli: [0, 250, 0], pricePerSec6: 28 }))).gpuShareFree, 1, "through the file the agent reads");
  // anything malformed is no GPU at all, never a guess
  for (const bad of [null, {}, { cards: [] }, { cards: [16368], usedMilli: [] }, { cards: [16368], usedMilli: [1001] }, { cards: [100], usedMilli: [0] },
    { cards: ["16368"], usedMilli: [0] }, { cards: new Array(17).fill(16368), usedMilli: new Array(17).fill(0) }]) {
    const a = availabilityOf(capacityRecord(conf, 0, 12, null, bad));
    assert.equal(a.gpu, false, JSON.stringify(bad)); assert.equal("cards" in a || "gpuShareFree" in a || "shielded" in a, false, JSON.stringify(bad));
    assert.equal(availabilityOf({ ...capacityRecord(conf, 0, 12), gpu: bad }).gpu, false, "a record's own bad cards: " + JSON.stringify(bad));
  }
});

test("what a host offers and runs, as its availability says it: the settings' whole offer, what is unleased, the registry's price", async () => {
  const { capacityRecord, availabilityOf, availabilityFromText } = await import("../linux/host/host-capacity.mjs");
  const conf = { slots: 2, cpus: 4, memoryMiB: 6144 };
  assert.deepEqual(availabilityOf(capacityRecord(conf, 0, 12)),
    { gpu: false, guests: 0, slots: 2, nodeVcpus: 8, nodeRamGb: 12, cpuShareFree: 1, vcpusFree: 8, ramGbFree: 12, askCpuPricePerSec6: 12, scope: "owner-only" });
  assert.deepEqual(availabilityOf(capacityRecord(conf, 1, 12)),
    { gpu: false, guests: 1, slots: 2, nodeVcpus: 8, nodeRamGb: 12, cpuShareFree: 0.5, vcpusFree: 4, ramGbFree: 6, askCpuPricePerSec6: 12, scope: "owner-only" });
  // the operator's opening is its own setting, and anything else is owner-only
  assert.equal(availabilityOf(capacityRecord({ ...conf, scope: "market" }, 0, 12)).scope, "market");
  assert.equal(availabilityOf(capacityRecord({ ...conf, scope: "everyone" }, 0, 12)).scope, "owner-only");
  assert.equal(availabilityFromText('{"slots":1,"cpus":2,"memoryMiB":1024,"guests":0,"scope":"Market"}').scope, "owner-only");
  const full = availabilityOf(capacityRecord({ slots: 1, cpus: 2, memoryMiB: 1024 }, 1, null));
  assert.equal(full.cpuShareFree, 0); assert.equal(full.ramGbFree, 0); assert.equal(full.nodeRamGb, 1); assert.equal("askCpuPricePerSec6" in full, false, "no price until the registry's is read");
  assert.equal("nodeGflops" in full, false, "no compute figure when none was measured");
  // a measured figure: the whole offer's, and the unleased slots' share of it
  const measured = { gflops: 301.23, perVcpu: 37.65, copies: 8 };
  const idle = availabilityOf(capacityRecord(conf, 0, 12, measured)), half = availabilityOf(capacityRecord(conf, 1, 12, measured));
  assert.equal(idle.nodeGflops, 301.2); assert.equal(idle.cpuGflopsFree, 301.2);
  assert.equal(half.nodeGflops, 301.2); assert.equal(half.cpuGflopsFree, 150.6);
  assert.deepEqual(half.computeMeasure, { source: "measured", gflops: 301.2, perVcpu: 37.7, copies: 8 });
  assert.equal(availabilityFromText(JSON.stringify(capacityRecord(conf, 1, 12, measured))).cpuGflopsFree, 150.6, "through the file the agent reads");
  for (const bad of [null, {}, { gflops: 0, perVcpu: 1, copies: 1 }, { gflops: -3, perVcpu: 1, copies: 1 }, { gflops: "300", perVcpu: 37, copies: 8 }, { gflops: 1e9, perVcpu: 37, copies: 8 },
    { gflops: NaN, perVcpu: 37, copies: 8 }, { gflops: 300, perVcpu: 37, copies: 0 }, { gflops: 300, perVcpu: 37, copies: 1.5 }, { gflops: 300, copies: 8 }]) {
    const a = availabilityOf(capacityRecord(conf, 0, 12, bad));
    assert.equal("nodeGflops" in a || "cpuGflopsFree" in a || "computeMeasure" in a, false, JSON.stringify(bad));
    assert.equal("nodeGflops" in availabilityOf({ ...capacityRecord(conf, 0, 12), compute: bad }), false, "a record's own bad figure: " + JSON.stringify(bad));
  }
  assert.equal(capacityRecord(conf, 9, 12).guests, 2, "never more guests than slots");
  assert.throws(() => capacityRecord({ slots: 0, cpus: 2, memoryMiB: 1024 }, 0), /out of range/);
  // the agent passes on only a well-formed record
  assert.deepEqual(availabilityFromText(JSON.stringify(capacityRecord(conf, 1, 12))).nodeVcpus, 8);
  for (const bad of ["", "{", "null", "[]", '{"slots":1}', '{"slots":1,"cpus":2,"memoryMiB":1024,"guests":2}', '{"slots":"1","cpus":2,"memoryMiB":1024,"guests":0}',
    '{"slots":1,"cpus":2,"memoryMiB":1e9,"guests":0}', '{"slots":1.5,"cpus":2,"memoryMiB":1024,"guests":0}'])
    assert.deepEqual(availabilityFromText(bad), {}, bad);
  assert.equal("askCpuPricePerSec6" in availabilityFromText('{"slots":1,"cpus":2,"memoryMiB":1024,"guests":0,"cpuPricePerSec6":-5}'), false);
  // the agent's answer: the record's fields, and what the host says of itself always last
  const agent = (await import("node:fs")).readFileSync(new URL("../linux/host/image/tree/usr/lib/enclave/agent.mjs", import.meta.url), "utf8");
  assert.match(agent, /\{ guests: 0, \.\.\.capacity, claimEnabled: open, fullService: false, tier: "linux-host", hostExcluded: false \}/);
  // it says it claims only when its operator opened it and a slot is free; never a full-service host, never an excluded one
  assert.match(agent, /const open = capacity\.scope === "market" && capacity\.vcpusFree > 0;/);
  assert.match((await import("node:fs")).readFileSync(new URL("../linux/host/image/build.sh", import.meta.url), "utf8"), /host-capacity\.mjs/, "the image carries the module the agent imports");
});

test("Shield is one tier: a deployment that names no backend, or names Shield's ledger name, is taken here too", async () => {
  for (const configCid of ["", "{}", '{"isolation":{"require":"hyperv-partition-per-app"}}']) {
    const d = dep(1, { configCid }), w = world([d]); await w.leases.tick();
    assert.deepEqual(w.sent, [["claim", d.id]], configCid);
  }
});

// 2026-12-09, the NucBox: the ledger pass stopped after one round and nothing was claimed until the host restarted. A
// pass waits for its steps and the next pass waits for the last one, so every step is bounded.
const never = () => new Promise(() => {});
test("a catalog read that never answers costs its deployment the pass, not every later pass", async () => {
  const stuck = dep(1), ok = dep(2), w = world([stuck, ok], { chain: { resolveAppRef: async (ref) => (ref.endsWith("/9") ? never() : { config: CONFIG }) }, opts: { stepMs: 20, slots: 2 } });
  stuck.appRef = "catalog://0x" + "cc".repeat(32) + "/9";
  const logs = []; w.leases.log = (m) => logs.push(m);
  await w.leases.tick();
  assert.deepEqual(w.sent, [["claim", ok.id]]);
  assert.ok(logs.some((m) => m.startsWith(stuck.id.slice(0, 10)) && /the catalog did not answer within/.test(m)), logs.join("\n"));
  assert.equal(w.leases.busy, false);
});

test("a ledger read that never answers ends the pass with a reason, and the next pass runs", async () => {
  let hang = true; const d = dep(1);
  const w = world([d], { chain: { allDeployments: async () => (hang ? never() : [d]) }, opts: { stepMs: 20 } });
  await assert.rejects(w.leases.tick(), /the ledger did not answer within/);
  assert.equal(w.leases.busy, false);
  hang = false; await w.leases.tick();
  assert.deepEqual(w.sent, [["claim", d.id]]);
});

test("a renewal or a guest's start that never returns does not hold the passes", async () => {
  const d = dep(1), w = world([d], { chain: { renewDeployment: async () => never() }, opts: { stepMs: 20, sendMs: 20 } });
  const logs = []; w.leases.log = (m) => logs.push(m);
  await w.leases.tick(); w.tick(500_000);
  await w.leases.renewDue();
  assert.ok(logs.some((m) => /renewal failed: the renewal did not answer within/.test(m)), logs.join("\n"));
  const s = world([dep(2)], { run: async () => never(), opts: { stepMs: 20, startMs: 20 } });
  await s.leases.tick();
  assert.deepEqual(s.sent.map((x) => x[0]), ["claim", "release"]);   // never left holding a lease for a guest that did not start
});

test("the host's compute is measured with one copy per offered vCPU, never more than the machine has, and a failure states no figure", async () => {
  const { measureHostCompute, WASMTIME } = await import("../linux/host/leased.mjs");
  const calls = [], lines = [];
  const measure = async (o) => { calls.push(o); return { gflops: 37.5 * o.instances, perInstance: 37.5, instances: o.instances, wallMs: 1200, runs: 2, method: "probe" }; };
  assert.deepEqual(await measureHostCompute({ slots: 6, cpus: 2 }, { measure, machineCpus: 16, wasmtime: WASMTIME, log: (m) => lines.push(m) }), { gflops: 450, perVcpu: 37.5, copies: 12 });
  assert.deepEqual(calls[0], { wasmtime: "/usr/bin/wasmtime", instances: 12 });
  assert.match(lines[0], /^compute measured: 450 GFLOPS for 12 copies, 37\.5 each/); assert.doesNotMatch(lines[0], /the machine has/);
  // an offer larger than the machine: one copy per CPU it has, and the log says so
  assert.deepEqual(await measureHostCompute({ slots: 8, cpus: 4 }, { measure, machineCpus: 16, log: (m) => lines.push(m) }), { gflops: 600, perVcpu: 37.5, copies: 16 });
  assert.match(lines[1], /the offer is 32 vCPUs and the machine has 16 CPUs/);
  // no figure rather than a convention
  for (const failing of [async () => { throw new Error("wasmtime compile exited 1"); }, async () => ({ gflops: 0, perInstance: 0 }), async () => ({ gflops: NaN, perInstance: 3 })]) {
    const said = [];
    assert.equal(await measureHostCompute({ slots: 1, cpus: 2 }, { measure: failing, machineCpus: 4, log: (m) => said.push(m) }), null);
    assert.match(said[0], /^compute NOT measured \(.*\): this host states no GFLOPS$/);
  }
});
