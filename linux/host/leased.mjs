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

const RUN = process.env.ENCLAVE_RUN || "/run/enclave", BOOT = `${RUN}/boot`, LIB = process.env.ENCLAVE_LIB || "/usr/lib/enclave";
const log = (m) => console.log(`[enclave leases] ${m}`);
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
export function parseAppsConf(text) {
  const pick = (re, d) => { const m = re.exec(text); return m ? m[1] : d; }, int = (k, d, lo, hi) => Math.min(Math.max(Number(pick(new RegExp(`^${k}=([0-9]{1,6})$`, "m"), d)), lo), hi);
  const gateways = pick(/^gateways=(\S{1,2000})$/m, "").split(",").filter((g) => /^https:\/\/[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?\/(?:[A-Za-z0-9._-]+\/)*$/.test(g));
  return { gateways, scope: pick(/^scope=(owner-only|market)$/m, "owner-only"), slots: int("slots", 1, 1, 16),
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
  const leases = new LinuxHostLeases({ chain, enclaveId, hostd, stateDir: `${RUN}/leases`, owners: [address], scope: conf.scope, slots: conf.slots, log,
    run: (o) => runLinuxHostApp({ ...o, imageDir: `${RUN}/images`, gateways: conf.gateways, maxBytes: conf.maxBytes, memoryMiB: conf.memoryMiB, cpus: conf.cpus, hostd, hostProof, policy, log }) });
  log(`taking leases as ${endpoint} (${enclaveId.slice(0, 10)}…), operator ${address}, scope ${conf.scope}, ${conf.slots} slot(s)`);
  const every = (ms, what, fn) => { let on = false; const go = async () => { if (on) return; on = true; try { await fn(); } catch (e) { log(`${what} failed: ${String(e.shortMessage || e.message).slice(0, 200)}`); } finally { on = false; } }; go(); setInterval(go, ms); };
  every(30_000, "the ledger pass", () => leases.tick());
  every(30_000, "the renewal pass", () => leases.renewDue());
  if (fs.existsSync(`${BOOT}/proof.key`)) every(300_000, "the proof pass", () => leases.prove());
}
if (process.argv[1] && /leased(\.bundle)?\.mjs$/.test(process.argv[1])) main().catch((e) => { log(`stopped: ${String(e.message).slice(0, 300)}`); process.exit(1); });
