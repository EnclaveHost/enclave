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
// With checkers it also keeps the network agent (enclave-network-agent.service: network/privacy-agent.mjs, bundled)
// told which apps run here, and gets each guest's own key a certificate for its name (network/linuxhost-app-serve.mjs).
// It registers nothing: the host must already be on the registry under this operator, as https://RELAY/t/NAME.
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

const RUN = process.env.ENCLAVE_RUN || "/run/enclave", BOOT = `${RUN}/boot`, LIB = process.env.ENCLAVE_LIB || "/usr/lib/enclave";
const log = (m) => console.log(`[enclave leases] ${m}`);
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
export function parseAppsConf(text) {
  const pick = (re, d) => { const m = re.exec(text); return m ? m[1] : d; }, int = (k, d, lo, hi) => Math.min(Math.max(Number(pick(new RegExp(`^${k}=([0-9]{1,6})$`, "m"), d)), lo), hi);
  const gateways = pick(/^gateways=(\S{1,2000})$/m, "").split(",").filter((g) => /^https:\/\/[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?\/(?:[A-Za-z0-9._-]+\/)*$/.test(g));
  const list = (k, re) => pick(new RegExp(`^${k}=(\\S{1,2000})$`, "m"), "").split(",").filter((x) => re.test(x));
  return { gateways, checkers: list("checkers", /^0x[0-9a-f]{40}$/), rpc: list("rpc", /^https:\/\/[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._\/-]*)?$/), scope: pick(/^scope=(owner-only|market)$/m, "owner-only"), slots: int("slots", 1, 1, 16),
    maxBytes: int("max-image-mib", 2048, 16, 65536) * 1048576, memoryMiB: int("memory-mib", 1024, 256, 65536), cpus: int("cpus", 2, 1, 64) };
}

async function main() {
  if (!fs.existsSync(`${BOOT}/operator.key`)) { log("no operator key on the boot partition: this host takes no leases"); return; }
  const conf = parseAppsConf(read(`${BOOT}/apps.conf`));
  if (!conf.gateways.length) { log("apps.conf names no gateway to fetch app images from: this host takes no leases"); return; }
  const images = read(`${BOOT}/images`).split(/\s+/).filter((l) => /^[0-9a-f]{64}(:[0-9a-f]{64})?$/.test(l));
  if (!images.length) { log("the operator admits no host image (images): this host takes no leases"); return; }
  const policy = { ekRoots: fs.readFileSync(`${LIB}/lab/relay/fixtures/tpm-roots.pem`, "utf8"), images };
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
  // registered, and to this key: otherwise every claim would revert, after the gas for it
  for (;;) {
    try {
      const e = await chain.readEnclave(enclaveId);
      if (String(e.operator || "").toLowerCase() === address && e.active !== false) break;
      log(`${endpoint} is not registered to ${address} (the registry says ${/^0x0+$/.test(String(e.operator)) ? "nobody" : e.operator}); waiting`);
    } catch (e) { log(`the registry could not be read: ${String(e.shortMessage || e.message).slice(0, 160)}`); }
    await new Promise((r) => setTimeout(r, 300_000));
  }
  await hostProof.get();   // a boot this operator does not admit takes nothing
  // ---- serving: the network agent's view of what runs here, and each guest's certificate
  const NET = `${RUN}/network`, AGENT_UNIT = "enclave-network-agent.service", relayBase = `https://${relay}`;
  const routed = conf.checkers.length > 0;
  if (!routed) log("apps.conf names no checkers: apps will run here but will not be routed");
  let leases = null;
  const tellAgent = async () => {
    if (!routed) return;
    const apps = [...leases.apps].map(([deploymentId, a]) => ({ deploymentId, appRef: a.appRef, configCid: a.configCid, port: a.port, expected: snpVmExpectation(a.versionConfig) }));
    fs.mkdirSync(`${NET}/expected`, { recursive: true, mode: 0o700 }); fs.mkdirSync(`${NET}/tpm`, { recursive: true, mode: 0o700 });
    if (fs.existsSync(`${BOOT}/ek.crt`) && !fs.existsSync(`${NET}/tpm/ek.crt`)) fs.copyFileSync(`${BOOT}/ek.crt`, `${NET}/tpm/ek.crt`);
    fs.writeFileSync(`${NET}/policy.json`, JSON.stringify(policy), { mode: 0o600 });
    const { config, expectedFiles } = linuxHostAgentConfig({ stateDir: NET, lib: LIB, operatorKeyFile: `${BOOT}/operator.key`, runner: enclaveId, endpoint, relayBase,
      addressBook: (process.env.ADDRESS_BOOK_ADDRESS || "0xab214342d5A490150A4A977063A2f88E21F80907").trim(), rpc: conf.rpc.length ? conf.rpc : ["https://base-rpc.publicnode.com"], checkers: conf.checkers,
      dns: [{ address: "1.1.1.1:443", serverName: "cloudflare-dns.com", path: "/dns-query" }, { address: "8.8.8.8:443", serverName: "dns.google", path: "/resolve" }],
      policyFile: `${NET}/policy.json`, tpmDir: `${NET}/tpm`, apps });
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
      const c = certs.get(id) || { renewAt: 0, nextAt: 0 };
      if (Date.now() < c.nextAt || Date.now() < c.renewAt) continue;
      try {
        const r = await certifyLinuxHostApp({ port: a.port, spkiSha256: a.spkiSha256, name: appNameFor(id), endpoint, relay: relayBase, sign: (message) => account.signMessage({ message }), csr });
        if (r.installed) { certs.set(id, { renewAt: r.renewAt, nextAt: 0 }); log(`${id.slice(0, 10)}: its guest serves a certificate for ${appNameFor(id)}`); }
        else certs.set(id, { renewAt: 0, nextAt: Date.now() + (r.none ? 3600_000 : r.retryMs) });
      } catch (e) { certs.set(id, { renewAt: 0, nextAt: Date.now() + 120_000 }); log(`${id.slice(0, 10)}: no certificate yet: ${String(e.message).slice(0, 200)}`); }
    }
  };
  leases = new LinuxHostLeases({ chain, enclaveId, hostd, stateDir: `${RUN}/leases`, owners: [address], scope: conf.scope, slots: conf.slots, log, onChange: tellAgent,
    run: (o) => runLinuxHostApp({ ...o, imageDir: `${RUN}/images`, gateways: conf.gateways, maxBytes: conf.maxBytes, memoryMiB: conf.memoryMiB, cpus: conf.cpus, hostd, hostProof, policy, log }) });
  log(`taking leases as ${endpoint} (${enclaveId.slice(0, 10)}…), operator ${address}, scope ${conf.scope}, ${conf.slots} slot(s)`);
  const every = (ms, what, fn) => { let on = false; const go = async () => { if (on) return; on = true; try { await fn(); } catch (e) { log(`${what} failed: ${String(e.shortMessage || e.message).slice(0, 200)}`); } finally { on = false; } }; go(); setInterval(go, ms); };
  every(30_000, "the ledger pass", () => leases.tick());
  every(30_000, "the renewal pass", () => leases.renewDue());
  every(60_000, "the certificate pass", certifyAll);
  if (fs.existsSync(`${BOOT}/proof.key`)) every(300_000, "the proof pass", () => leases.prove());
}
if (process.argv[1] && /leased(\.bundle)?\.mjs$/.test(process.argv[1])) main().catch((e) => { log(`stopped: ${String(e.message).slice(0, 300)}`); process.exit(1); });
