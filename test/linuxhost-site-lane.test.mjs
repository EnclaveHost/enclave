// The site's side of the Linux Shield tenant lane: an opened Linux host is listed and is a target only for a deployment
// that names linux-host-vm; no other ranking, quote or plan offers it, however cheap it is.
import test from "node:test";
import assert from "node:assert/strict";
import { rankEnclavesFor, pickEnclaveFor, moveTargetsFor, appHostVisible, ownerHostListed } from "../site/js/core/pricing.js";
import { isolationOptions, withIsolationRequirements, hostMeetsTeeRequirements, hostsTakeConfig, linuxHostMarketRow } from "../site/js/core/isolation-options.js";
import { resourceHosts } from "../site/js/core/resource-plan.js";

const now = Math.floor(Date.now() / 1000);
const avail = { claimEnabled: true, gpu: false, nodeVcpus: 12, nodeRamGb: 48, cpuShareFree: 0.8, askCpuPricePerSec6: 12 };
const lane = { id: "0x" + "a".repeat(64), name: "nucbox", tunnel: true, mode: "linux-host", ownerOnly: true, serving: true, eligible: true, lastSeen: now,
  market: "linux-host-vm", appEvidenceRequired: true, operatorExcluded: false, availability: { ...avail } };
const snp = { id: "0x" + "b".repeat(64), name: "metal0", mode: "snp", serving: true, eligible: true, lastSeen: now,
  availability: { ...avail, nodeRamGb: 64, nodeGflops: 800, askCpuPricePerSec6: 500, isolation: "snp-guest-per-app" } };
const rows = [lane, snp];
const app = { memMb: 512, cpuGflops: 10 };

test("no deployment is ranked, picked or moved onto an opened Linux host unless it names the backend", () => {
  assert.deepEqual(rankEnclavesFor(app, rows).map(c => c.name), ["metal0"]);
  assert.equal(pickEnclaveFor(app, rows).name, "metal0");
  assert.deepEqual(moveTargetsFor(app, rows, "").map(c => c.name), ["metal0"]);
  assert.deepEqual(rankEnclavesFor({ ...app, isolationRequire: "linux-host-vm" }, rows).map(c => c.name), ["nucbox"]);
  assert.equal(pickEnclaveFor(app, [lane]).none, "no live enclave is taking work right now");
});

test("a Linux host row missing any part of the relay's lane verdict is neither listed for sale nor a target", () => {
  assert.equal(appHostVisible(lane), true); assert.equal(ownerHostListed(lane), false);
  for (const off of [{ market: undefined }, { eligible: false }, { appEvidenceRequired: false }, { operatorExcluded: true }, { operatorExcluded: undefined }, { tunnel: false }]) {
    const row = { ...lane, ...off };
    assert.equal(linuxHostMarketRow(row), false);
    assert.equal(appHostVisible(row), false);
    assert.deepEqual(rankEnclavesFor({ ...app, isolationRequire: "linux-host-vm" }, [row, snp]), []);
    assert.deepEqual(rankEnclavesFor(app, [row, snp]).map(c => c.name), ["metal0"]);
  }
  // owner-only and not opened: the status row of the public list, as before
  assert.equal(ownerHostListed({ ...lane, eligible: false, market: undefined }), true);
});

test("the Linux choice is written as the backend's name alone, and never with a TEE requirement", () => {
  const text = withIsolationRequirements('{"gpu":{"optional":true}}', { cpuTee: false, gpuTee: false, linuxHost: true });
  assert.deepEqual(JSON.parse(text), { gpu: { optional: true }, isolation: { require: "linux-host-vm" } });
  const read = isolationOptions(text);
  assert.equal(read.linuxHost, true); assert.equal(read.cpuTee, false);
  assert.throws(() => withIsolationRequirements("", { cpuTee: true, gpuTee: false, linuxHost: true }), /no CPU or GPU TEE/);
  // clearing it writes the portable requirements again
  assert.deepEqual(JSON.parse(withIsolationRequirements(text, { cpuTee: true, gpuTee: false })).isolation, { cpuTee: true, gpuTee: false });
  assert.equal(isolationOptions("").linuxHost, false);
  assert.equal(hostMeetsTeeRequirements(lane, { cpuTee: false, gpuTee: false, linuxHost: true }), true);
  assert.equal(hostMeetsTeeRequirements(snp, { cpuTee: false, gpuTee: false, linuxHost: true }), false);
  assert.equal(hostMeetsTeeRequirements(lane, { cpuTee: false, gpuTee: false }), false);
  assert.equal(hostMeetsTeeRequirements(snp, { cpuTee: true, gpuTee: false }), true);
  // config overrides: judged on the hosts the record could go to, never on a Linux host for another record
  assert.equal(hostsTakeConfig([{ ...lane, availability: { ...avail, configOverride: true } }], ""), false);
});

test("the resource plan says why a host is not the deployment's", () => {
  const plain = resourceHosts(app, rows, "");
  assert.equal(plain.find(h => h.name === "nucbox").reason, "Takes only deployments that choose a Linux host");
  assert.equal(plain.find(h => h.name === "metal0").reason, "");
  const chosen = resourceHosts(app, rows, '{"isolation":{"require":"linux-host-vm"}}');
  assert.equal(chosen.find(h => h.name === "metal0").reason, "This deployment chose a Linux host");
  // the Linux host reports no compute figure, so the planner sizes nothing on it and says so
  assert.equal(chosen.find(h => h.name === "nucbox").reason, "Capacity report unavailable");
  assert.equal(resourceHosts(app, [{ ...lane, availability: { ...avail, nodeGflops: 750 } }], '{"isolation":{"require":"linux-host-vm"}}')[0].reason, "");
});
