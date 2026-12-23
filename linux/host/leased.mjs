// linux/host/leased.mjs - the Linux host's lease service (docs/design/linux-shield-host.md; LAB). In the host image it
// is one bundled file (image/bundle.mjs) started by enclave-leased.service. It does nothing at all unless the owner
// left an operator key on the boot partition; with one it runs network/linuxhost-lease-loop.mjs against the ledger.
//
// Everything it reads is the owner's unmeasured choice for this boot, copied to /run/enclave/boot by the start-up
// script: operator.key and proof.key (0x and 64 hex digits each), images (the host images this operator admits, one
// IMAGE or IMAGE:KERNEL per line: the policy its own boot is judged by before it admits any guest), and apps.conf:
//   gateways=https://HOST/ipfs/[,...]   where app images are fetched from (content-addressed: a gateway cannot substitute)
//   scope=owner-only|market             default owner-only: this operator's own deployments
//   slots=N  max-image-mib=N  memory-mib=N  cpus=N
//   checkers=0xADDR[,...]               the Enclave network checkers this operator trusts; without them apps run but
//                                       are not routed (no network agent is started)
//   rpc=https://HOST/...[,...]          chain RPCs for the network agent (default: one public Base RPC)
//   directories=https://HOST[,...]      the Enclave network's public directories, as the operator's other hosts name them
// leased.env (optional) is this service's environment: the app-funded lease gas settings of network/lease-gas-runtime.mjs
// (ENCLAVE_LEASE_GAS_FILE=/run/enclave/boot/lease-gas.json for the reviewed record left beside it, _DIGEST, _RPCS,
// _RELAYS), or other chain endpoints (BASE_RPC, BASE_RPCS). Without gas settings a claim is the operator key's own
// transaction, and that key holds nothing.
// With checkers it also keeps the network agent (enclave-network-agent.service: network/privacy-agent.mjs, bundled)
// told which apps run here, and gets each guest's own key a certificate for its name (network/linuxhost-app-serve.mjs).
//   cpu-price-per-sec6=N                what this host asks per second for the whole machine (default 12)
//   gpu-cards=MIB[,MIB...] | N x MIB    the cards whose shares this host sells, by VRAM in MiB (up to 16; "10x16368"):
//                                       each guest that bought a share is routed to the Shield worker of its card,
//                                       which the owner's system runs (linux/host/owner-gpu-workers.sh). None by default.
//   gpu-price-per-sec6=N                what one WHOLE card costs per second, micro-USDC (default 28: $0.10 an hour)
//   gpu-name=NAME                       what the cards are, for the host list (letters, digits, spaces, ._()+-)
// The operator key and the proof key are this host's own (made at boot when apps.conf first appears); neither holds funds. A host the
// registry does not know registers itself through the relay's paymaster route (windows/node/sponsor.mjs, as the
// Shield host on Windows does): once per TPM, for the key its attach named. It never sends a registration it would
// have to pay for, and it never takes over an endpoint registered to another key.
// App images and leases live in memory (this host has no disk of its own), so a restart of the machine fetches again.
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import * as chain from "../../windows/node/chain.mjs";
import { LinuxHostLeases } from "../../network/linuxhost-lease-loop.mjs";
import { runLinuxHostApp } from "../../network/linuxhost-app-runner.mjs";
import { LinuxHostProof } from "../../network/linuxhost-host-proof.mjs";
import { parseToolOutput } from "./linuxhost-evidence.mjs";
import { certifyLinuxHostApp, linuxHostAgentConfig, appNameFor } from "../../network/linuxhost-app-serve.mjs";
import { snpVmExpectation } from "../../network/snp-vm-app.mjs";
import { privateKeyToAccount } from "viem/accounts";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { createPrivateKey } from "node:crypto";
import { sponsoredRegister } from "../../windows/node/sponsor.mjs";
import { verifyDelegation, MAX_DELEGATIONS } from "../../relay/host-delegation.mjs";
import { capacityRecord } from "./host-capacity.mjs";
import os from "node:os";
import { measureGflops } from "../../metal/compute-measure.mjs";
import { DEFAULT_UNIT_PER_HOUR, perSec6Of } from "../../windows/node/price-guide.mjs";

// What a host charges for its whole offer when its owner names no price: the price guide's default unit for a CPU
// without a TEE (USDC per hour per GB x GFLOPS, windows/node/price-guide.mjs), times this offer's memory and the
// fleet's floor figure of 62.5 GFLOPS per vCPU (the price is set before, and apart from, the measurement below: a
// re-price is the operator's own transaction, and a figure that moves with each boot must not move it). The registry takes whole micro-USDC
// per second and no zero, so a small offer lands on 1.
export const GFLOPS_PER_VCPU = 62.5;
export const defaultCpuPricePerSec6 = ({ slots, cpus, memoryMiB }) =>
  perSec6Of(DEFAULT_UNIT_PER_HOUR.cpu * (slots * memoryMiB / 1024) * (slots * cpus * GFLOPS_PER_VCPU));

// This host's compute, MEASURED once at start, before anything is offered: the fleet's flops-probe (an exactly counted
// f32x4 multiply-add workload, metal/compute-measure.mjs) under the image's own wasmtime, one copy for every vCPU the
// host offers (slots x cpus) all at once, or one per CPU of the machine when it offers more than it has. It runs on the
// host, beside whatever the owner's guest and the apps are doing at that moment, and not inside a guest. A measurement
// that cannot run leaves no figure: this host never states the 62.5-per-vCPU convention as its compute.
export const WASMTIME = "/usr/bin/wasmtime";
export async function measureHostCompute({ slots, cpus }, { measure = measureGflops, machineCpus = os.availableParallelism(), wasmtime = process.env.WASMTIME_BIN || WASMTIME, log = () => {} } = {}) {
  const copies = Math.max(1, Math.min(slots * cpus, machineCpus));
  try {
    const m = await measure({ wasmtime, instances: copies });
    if (!(m.gflops > 0) || !(m.perInstance > 0)) throw new Error("the measurement gave no figure");
    log(`compute measured: ${m.gflops} GFLOPS for ${copies} copies, ${m.perInstance} each (${m.wallMs} ms, ${m.runs} runs; flops-probe under this image's wasmtime, on the host)`
      + (copies < slots * cpus ? `; the offer is ${slots * cpus} vCPUs and the machine has ${machineCpus} CPUs` : ""));
    return { gflops: m.gflops, perVcpu: m.perInstance, copies };
  } catch (e) { log(`compute NOT measured (${String(e.message).slice(0, 200)}): this host states no GFLOPS`); return null; }
}

const RUN = process.env.ENCLAVE_RUN || "/run/enclave", BOOT = `${RUN}/boot`, LIB = process.env.ENCLAVE_LIB || "/usr/lib/enclave";
const log = (m) => console.log(`[enclave leases] ${m}`);
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
// $0.10 per card-hour in micro-USDC per second, rounded up to a whole unit (the registry takes whole units)
export const DEFAULT_GPU_PRICE_PER_SEC6 = 28;
/** gpu-cards: "16368,16368" or "10x16368" (MiB each, 256 to 1 Mi); anything malformed offers no card. */
export function parseGpuCards(v) {
  const t = String(v || "").trim(); if (!t) return [];
  const n = /^([0-9]{1,2})x([0-9]{3,7})$/.exec(t);
  const cards = n ? new Array(Number(n[1])).fill(Number(n[2])) : t.split(",").map((x) => (/^[0-9]{3,7}$/.test(x) ? Number(x) : NaN));
  return cards.length >= 1 && cards.length <= 16 && cards.every((c) => Number.isInteger(c) && c >= 256 && c <= 1 << 20) ? cards : [];
}
export function parseAppsConf(text) {
  const pick = (re, d) => { const m = re.exec(text); return m ? m[1] : d; }, int = (k, d, lo, hi) => Math.min(Math.max(Number(pick(new RegExp(`^${k}=([0-9]{1,6})$`, "m"), d)), lo), hi);
  const gateways = pick(/^gateways=(\S{1,2000})$/m, "").split(",").filter((g) => /^https:\/\/[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?\/(?:[A-Za-z0-9._-]+\/)*$/.test(g));
  const list = (k, re) => pick(new RegExp(`^${k}=(\\S{1,2000})$`, "m"), "").split(",").filter((x) => re.test(x));
  const slots = int("slots", 1, 1, 16), memoryMiB = int("memory-mib", 1024, 256, 65536), cpus = int("cpus", 2, 1, 64);
  const gpuCards = parseGpuCards(pick(/^gpu-cards=(\S{1,200})$/m, ""));
  return { cpuPricePerSec6: int("cpu-price-per-sec6", defaultCpuPricePerSec6({ slots, cpus, memoryMiB }), 1, 1000000), gpuCards,
    gpuPricePerSec6: gpuCards.length ? int("gpu-price-per-sec6", DEFAULT_GPU_PRICE_PER_SEC6, 1, 1000000) : 0,
    gpuName: pick(/^gpu-name=([A-Za-z0-9 ._()+-]{1,64})$/m, null), gateways, directories: list("directories", /^https?:\/\/[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?$/).slice(0, 8), checkers: list("checkers", /^0x[0-9a-f]{40}$/), rpc: list("rpc", /^https:\/\/[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._\/-]*)?$/), scope: pick(/^scope=(owner-only|market)$/m, "owner-only"), slots,
    maxBytes: int("max-image-mib", 2048, 16, 65536) * 1048576, memoryMiB, cpus };
}

// After a boot the first gateway is often this machine's own (get.enclave.host, served from the owner's system), which
// comes up minutes after this service; the public ones answer 429 to a burst. A pass that claimed then would fetch
// nothing, give the lease back and refuse that deployment for 15 minutes (the NucBox, 12-23: KVM Box down a quarter of
// an hour after every restart). So the first pass waits until the first gateway answers at all (any HTTP status: it is
// up), or `maxMs` pass. Nothing is claimed before then, so nothing is held for it.
export async function gatewayAnswers(url, { fetchImpl = globalThis.fetch, everyMs = 10_000, maxMs = 900_000, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const t0 = now();
  for (;;) {
    try { await fetchImpl(url, { method: "HEAD", signal: AbortSignal.timeout(10_000) }); return true; } catch { /* not up yet */ }
    if (now() - t0 >= maxMs) return false;
    await sleep(everyMs);
  }
}

async function main() {
  if (!fs.existsSync(`${BOOT}/operator.key`)) { log("no operator key on the boot partition: this host takes no leases"); return; }
  const conf = parseAppsConf(read(`${BOOT}/apps.conf`));
  if (!conf.gateways.length) { log("apps.conf names no gateway to fetch app images from: this host takes no leases"); return; }
  const images = read(`${BOOT}/images`).split(/\s+/).filter((l) => /^[0-9a-f]{64}(:[0-9a-f]{64})?$/.test(l));
  if (!images.length) { log("the operator admits no host image (images): this host takes no leases"); return; }
  const policy = { ekRoots: fs.readFileSync(`${LIB}/lab/relay/fixtures/tpm-roots.pem`, "utf8"), images };
  // a lab image (build.sh with ENCLAVE_LAB_EK_ROOTS) also carries the software TPM's maker id; a release image has no such file
  const labMakers = read(`${LIB}/lab/relay/fixtures/lab-tpm-makers`).split(/\s+/).filter((m) => /^[0-9a-f]{8}$/.test(m));
  if (labMakers.length) { policy.labTpmMakers = labMakers; log(`LAB IMAGE: also admits TPM maker(s) ${labMakers.join(", ")}; this host's proofs mean nothing outside a rehearsal`); }
  let name = ""; for (let i = 0; i < 120 && !(name = read(`${RUN}/host-name`).trim()); i++) await new Promise((r) => setTimeout(r, 5000));
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) { log("the tunnel agent has not named this host: no leases"); return; }
  const relay = (/^relay=wss?:\/\/([A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?)\//m.exec(read(`${RUN}/host.conf`)) || [])[1] || "api.enclave.host";
  const endpoint = `https://${relay}/t/${name}`, enclaveId = chain.enclaveIdOf(endpoint).toLowerCase();

  fs.mkdirSync(`${RUN}/leased-tpm`, { recursive: true, mode: 0o700 });
  if (fs.existsSync(`${BOOT}/ek.crt`) && !fs.existsSync(`${RUN}/leased-tpm/ek.crt`)) fs.copyFileSync(`${BOOT}/ek.crt`, `${RUN}/leased-tpm/ek.crt`);
  let busy = Promise.resolve();   // one TPM command at a time
  const tpm = (cmd) => (busy = busy.catch(() => {}).then(() => new Promise((res, rej) => {
    if (!/^[a-z]+( [0-9a-f]+)*$/.test(cmd)) return rej(new Error("bad TPM command"));
    execFile("/bin/sh", [`${LIB}/tpm-evidence.sh`, ...cmd.split(" ")], { maxBuffer: 16 << 20, timeout: 60000, env: { ...process.env, ENCLAVE_TPM_DIR: `${RUN}/leased-tpm` } },
      (e, out, err) => (e ? rej(new Error(`tpm ${cmd.split(" ")[0]}: ${String(err || e.message).trim().slice(0, 300)}`)) : res(parseToolOutput(out))));
  })));
  const readLog = (p) => { if (!/^\/sys\/kernel\/security\/[a-z0-9/_]+$/.test(p)) throw new Error("unexpected log path"); return fs.readFileSync(p); };
  const hostProof = new LinuxHostProof({ tpm, readLog, policy });
  const hostd = (op, guest) => new Promise((res, rej) => {
    const c = net.createConnection(`${RUN}/hostd.sock`, () => c.write(JSON.stringify({ op, name: guest }) + "\n"));
    let s = ""; c.on("data", (x) => { s += x; }); c.on("end", () => { try { res(JSON.parse(s)); } catch { rej(new Error("the host service gave no answer")); } }); c.on("error", rej);
  });

  await chain.resolveAddresses();
  const operator = chain.loadOperator(`${BOOT}/operator.key`);
  if (fs.existsSync(`${BOOT}/proof.key`)) chain.loadProofKey(`${BOOT}/proof.key`);
  fs.mkdirSync(`${RUN}/leases`, { recursive: true, mode: 0o700 });
  chain.setLeaseJournal(`${RUN}/leases/releases.json`);
  const address = String(operator?.address || operator || "").toLowerCase();
  await hostProof.get();   // a boot this operator does not admit registers and takes nothing
  // measured before anything is offered. Once more ten minutes later, keeping the higher figure: the first run shares
  // the machine with the owner's system starting up, and what is stated is what the offered vCPUs can do.
  let compute = await measureHostCompute(conf, { log }), tellCapacity = () => {};
  setTimeout(async () => {
    const again = await measureHostCompute(conf, { log });
    if (again && (!compute || again.gflops > compute.gflops)) { compute = again; tellCapacity(); }
  }, 600_000).unref();
  // registered, and to this key: otherwise every claim would revert. Nobody's yet: ask the paymaster route, once the
  // tunnel agent has attached with this key's signature (the relay sponsors only the key the attach named).
  const rpcs = conf.rpc.length ? conf.rpc : ["https://base-rpc.publicnode.com"], client = createPublicClient({ chain: base, transport: http(rpcs[0]) });
  let registryPrice = null;   // what the ledger charges for the whole offer: the registry's figure, never the setting's
  let registryGpuPrice = null; // and for one whole card
  for (let wait = 60_000; ; wait = Math.min(wait * 2, 1800_000)) {
    try {
      const e = await chain.readEnclave(enclaveId), holder = String(e.operator || "").toLowerCase();
      registryPrice = Number(e.cpuPricePerSec6) || null; registryGpuPrice = Number(e.gpuPricePerSec6) || null;
      // the ledger refuses every claim of a host that published no proof key ("no proof key"), so a registration
      // without this host's own is not one it can work under: register() by the same operator replaces it
      const proof = chain.proofAddress ? chain.proofAddress() : null, proofPublished = !proof || String(e.proofKey || "").toLowerCase() === String(proof).toLowerCase();
      if (holder === address && e.active !== false && proofPublished) break;
      if (!/^0x0+$/.test(holder) && holder !== address) log(`${endpoint} is registered to ${holder}, not to this host's key ${address}; waiting`);
      else {
        if (holder === address) log(`${endpoint} is registered without this host's proof key ${proof}: registering again through the paymaster, which sponsors a machine once (its owner clears an earlier sponsorship with forgetHardware)`);
        const transportKey = createPrivateKey(fs.readFileSync(`${RUN}/transport.key`));
        const r = await sponsoredRegister({ relayBase: `https://${relay}`, name, transportKey, operator: chain.operatorAccount(), client, registry: chain.addresses.registry, log,
          args: { endpoint, repo: "EnclaveHost/enclave", measurement: "0x" + String(hostProof.current.image).slice(0, 64), cpuPricePerSec6: conf.cpuPricePerSec6, gpuPricePerSec6: conf.gpuPricePerSec6, proofKey: proof || "0x0000000000000000000000000000000000000000" } });
        log(`registered ${endpoint} to ${address} through the paymaster (${String(r.tx || "").slice(0, 18)}…)`);
        // the relay learns a host's hosting delegations at attach, and this host attached before it was registered:
        // attach again, now as a registered operator, so the owners who delegated to it are served from the start
        await new Promise((res) => execFile("systemctl", ["restart", "enclave-agent.service"], { timeout: 60000 }, (e) => { if (e) log(`the tunnel agent did not restart: ${String(e.message).slice(0, 160)}`); res(); }));
        continue;
      }
    } catch (e) { log(`not registered yet: ${String(e.shortMessage || e.message).slice(0, 240)}`); }
    await new Promise((r) => setTimeout(r, wait));
  }
  // ---- serving: the network agent's view of what runs here, and each guest's certificate
  const NET = `${RUN}/network`, AGENT_UNIT = "enclave-network-agent.service", relayBase = `https://${relay}`;
  const routed = conf.checkers.length > 0;
  if (!routed) log("apps.conf names no checkers: apps will run here but will not be routed");
  let leases = null;
  // what this host offers and runs, for the tunnel agent's /availability (host-capacity.mjs)
  tellCapacity = () => {
    try {
      const gpu = conf.gpuCards.length ? { cards: conf.gpuCards, usedMilli: leases ? leases.gpuUsedMilli() : conf.gpuCards.map(() => 0), pricePerSec6: registryGpuPrice, ...(conf.gpuName ? { device: conf.gpuName } : {}) } : null;
      fs.writeFileSync(`${RUN}/capacity.json.new`, JSON.stringify(capacityRecord(conf, leases ? leases.apps.size : 0, registryPrice, compute, gpu)), { mode: 0o600 });
      fs.renameSync(`${RUN}/capacity.json.new`, `${RUN}/capacity.json`);
    } catch (e) { log(`the capacity record was not written: ${String(e.message).slice(0, 160)}`); }
  };
  // the registry holds another price than the owner's setting (or its default): re-price, which is this operator's own
  // transaction and so needs gas on its key. Tried once a boot; until it lands the host reports the registry's price.
  if ((registryPrice && registryPrice !== conf.cpuPricePerSec6) || (registryGpuPrice || 0) !== conf.gpuPricePerSec6) {
    try { await chain.setPrices(enclaveId, conf.cpuPricePerSec6, conf.gpuPricePerSec6);
      log(`re-priced from ${registryPrice} to ${conf.cpuPricePerSec6} micro-USDC per second for the whole offer, and from ${registryGpuPrice || 0} to ${conf.gpuPricePerSec6} for one card`);
      registryPrice = conf.cpuPricePerSec6; registryGpuPrice = conf.gpuPricePerSec6 || null; }
    catch (e) { log(`the registry prices this host at ${registryPrice} (and ${registryGpuPrice || 0} a card) micro-USDC per second and its settings are ${conf.cpuPricePerSec6} (and ${conf.gpuPricePerSec6}); re-pricing did not go through (it is this operator's own transaction): ${String(e.shortMessage || e.message).slice(0, 160)}`); }
  }
  const tellAgent = async () => {
    tellCapacity();
    if (!routed) return;
    const apps = [...leases.apps].map(([deploymentId, a]) => ({ deploymentId, appRef: a.appRef, configCid: a.configCid, port: a.port, expected: snpVmExpectation(a.versionConfig) }));
    fs.mkdirSync(`${NET}/expected`, { recursive: true, mode: 0o700 }); fs.mkdirSync(`${NET}/tpm`, { recursive: true, mode: 0o700 });
    if (fs.existsSync(`${BOOT}/ek.crt`) && !fs.existsSync(`${NET}/tpm/ek.crt`)) fs.copyFileSync(`${BOOT}/ek.crt`, `${NET}/tpm/ek.crt`);
    fs.writeFileSync(`${NET}/policy.json`, JSON.stringify(policy), { mode: 0o600 });
    const { config, expectedFiles } = linuxHostAgentConfig({ stateDir: NET, lib: LIB, operatorKeyFile: `${BOOT}/operator.key`, runner: enclaveId, endpoint, relayBase,
      addressBook: (process.env.ADDRESS_BOOK_ADDRESS || "0xab214342d5A490150A4A977063A2f88E21F80907").trim(), rpc: conf.rpc.length >= 2 ? conf.rpc : chain.rpcUrls(), checkers: conf.checkers,   // the agent wants independent origins that agree: one is refused
      dns: [{ address: "1.1.1.1:443", serverName: "cloudflare-dns.com", path: "/dns-query" }, { address: "8.8.8.8:443", serverName: "dns.google", path: "/resolve" }],
      policyFile: `${NET}/policy.json`, tpmDir: `${NET}/tpm`, directories: conf.directories, apps });
    for (const f of fs.readdirSync(`${NET}/expected`)) if (!expectedFiles.some(([file]) => file.endsWith("/" + f))) fs.rmSync(`${NET}/expected/${f}`, { force: true });
    for (const [file, value] of expectedFiles) fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    fs.writeFileSync(`${NET}/agent.json.new`, JSON.stringify(config), { mode: 0o600 }); fs.renameSync(`${NET}/agent.json.new`, `${NET}/agent.json`);
    await new Promise((res) => execFile("systemctl", [apps.length ? "restart" : "stop", AGENT_UNIT], { timeout: 60000 }, (e) => { if (e) log(`the network agent did not ${apps.length ? "restart" : "stop"}: ${String(e.message).slice(0, 160)}`); res(); }));
  };
  const account = privateKeyToAccount(fs.readFileSync(`${BOOT}/operator.key`, "utf8").trim()), certs = new Map();   // id -> { renewAt, nextAt }
  const certifyAll = async () => {
    const csr = await import("../../relay/certs.js").then((m) => ({ parse: m.parseCsr, message: m.issueMessage }));
    for (const id of [...certs.keys()]) if (!leases.apps.has(id)) certs.delete(id);
    for (const [id, a] of leases.apps) {
      // what is remembered is about ONE guest key: a deployment that was restarted (a new version, a new lease) has a new
      // guest, and an answer its predecessor gave ("no certificate request", an installed chain) says nothing about it
      let c = certs.get(id) || { renewAt: 0, nextAt: 0 };
      if (c.spki !== a.spkiSha256) c = { renewAt: 0, nextAt: 0 };
      if (Date.now() < c.nextAt || Date.now() < c.renewAt) continue;
      try {
        const r = await certifyLinuxHostApp({ port: a.port, spkiSha256: a.spkiSha256, name: appNameFor(id), endpoint, relay: relayBase, sign: (message) => account.signMessage({ message }), csr });
        if (r.installed) { certs.set(id, { spki: a.spkiSha256, renewAt: r.renewAt, nextAt: 0 }); log(`${id.slice(0, 10)}: its guest serves a certificate for ${appNameFor(id)}`); }
        else { certs.set(id, { spki: a.spkiSha256, renewAt: 0, nextAt: Date.now() + (r.none ? 3600_000 : r.retryMs) });
          if (r.none) log(`${id.slice(0, 10)}: its guest asks for no certificate (its front has no zone): it cannot be routed by name`);
          else log(`${id.slice(0, 10)}: its certificate is ordered; asking again in ${Math.round(r.retryMs / 1000)} s`); }
      } catch (e) { certs.set(id, { spki: a.spkiSha256, renewAt: 0, nextAt: Date.now() + 120_000 }); log(`${id.slice(0, 10)}: no certificate yet: ${String(e.message).slice(0, 200)}`); }
    }
  };
  // whose deployments this host serves: its operator's (a key that owns nothing) and those of every owner who signed a
  // hosting delegation to this operator for this host (EFI/enclave/delegations.json; relay/host-delegation.mjs, the
  // relay judges the same messages). Read again as they expire.
  const servedOwners = async () => {
    const owners = [address]; let list = [];
    try { list = JSON.parse(read(`${BOOT}/delegations.json`) || "[]"); } catch { log("delegations.json is not readable JSON"); }
    for (const d of (Array.isArray(list) ? list : []).slice(0, MAX_DELEGATIONS)) {
      const v = await verifyDelegation(d, { operator: address, box: name, chain: 8453, registry: chain.addresses.registry });
      if (v.ok) owners.push(v.owner); else log(`a hosting delegation is not honoured: ${v.reason}`);
    }
    return owners;
  };
  const owners = await servedOwners();
  leases = new LinuxHostLeases({ chain, enclaveId, hostd, stateDir: `${RUN}/leases`, owners, scope: conf.scope, slots: conf.slots, log, onChange: tellAgent, cards: conf.gpuCards,
    run: (o) => runLinuxHostApp({ ...o, imageDir: `${RUN}/images`, gateways: conf.gateways, maxBytes: conf.maxBytes, memoryMiB: conf.memoryMiB, cpus: conf.cpus, hostd, hostProof, policy, log }) });
  setInterval(async () => { try { leases.owners = new Set((await servedOwners()).map((a) => a.toLowerCase())); } catch {} }, 600_000);
  tellCapacity();
  log(`serving ${owners.length} owner(s): ${owners.join(", ")}`);
  log(`taking leases as ${endpoint} (${enclaveId.slice(0, 10)}…), operator ${address}, scope ${conf.scope}, ${conf.slots} slot(s)${conf.gpuCards.length ? `, shares of ${conf.gpuCards.length} card(s) at ${conf.gpuPricePerSec6} a card` : ""}`);
  if (conf.gateways[0]) {
    const up = await gatewayAnswers(conf.gateways[0]);
    log(up ? `${conf.gateways[0]} answers: taking leases` : `${conf.gateways[0]} did not answer in 15 minutes: taking leases anyway (the other gateways may serve)`);
  }
  const every = (ms, what, fn) => { let on = false; const go = async () => { if (on) return; on = true; try { await fn(); } catch (e) { log(`${what} failed: ${String(e.shortMessage || e.message).slice(0, 200)}`); } finally { on = false; } }; go(); setInterval(go, ms); };
  every(30_000, "the ledger pass", () => leases.tick());
  every(30_000, "the renewal pass", () => leases.renewDue());
  every(60_000, "the certificate pass", certifyAll);
  if (fs.existsSync(`${BOOT}/proof.key`)) every(300_000, "the proof pass", () => leases.prove());
}
if (process.argv[1] && /leased(\.bundle)?\.mjs$/.test(process.argv[1])) main().catch((e) => { log(`stopped: ${String(e.message).slice(0, 300)}`); process.exit(1); });
