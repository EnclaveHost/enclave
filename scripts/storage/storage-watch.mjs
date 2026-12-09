#!/usr/bin/env node
// scripts/storage/storage-watch.mjs - the watch that would have caught the 2026-11 image loss before it happened.
//
// What went wrong (docs/operations/sia-funding-image-loss-20261209.md): the Sia indexer's wallet ran dry on 2026-11-11,
// contract renewals failed for four weeks, hosts dropped their sectors, and app images in ipfs.enclave.host (sia-s3)
// became unreadable and left the index. Nothing watched the wallet, and nothing checked that a deployment's image
// still answered, so the first sign was a deployment that could not start.
//
// Three checks, each one line in the journal; any problem also raises a desktop notification on this workstation:
//   funding   the indexer's spendable balance against what the next renewal round needs (good contracts x
//             --renew-sc), and any renewal refused for lack of funds in the last two hours. Read on the storage VM
//             through --storage-ssh (its admin password never leaves the VM).
//   images    every image a live (non-stopped) deployment of --owner runs must answer on its store.
//   archive   every image that answers is copied once into --archive, checked against its CID, so a lost image is
//             a re-upload, not a rebuild.
//
//   node scripts/storage/storage-watch.mjs [--owner 0x…] [--archive DIR] [--storage-ssh "ssh …"] [--renew-sc 17]
//        [--no-notify] [--json]
// Exit 0 when everything is in order, 1 when something needs the owner.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);

const DEFAULTS = {
  owner: "0x0b2d009c0c9af05b12100d77f3c815fea822ee61",
  api: "https://api.enclave.host",
  ipfs: "https://ipfs.enclave.host",
  vmStore: "https://get.enclave.host/windows/lab-linuxhost",
  rpc: "https://base-rpc.publicnode.com",
  catalog: "0x18419CA2b502D423A8de6269AEeE171a378626e3",
  archive: path.join(os.homedir(), "enclave-image-archive"),
  renewSc: 17,
  maxArchiveBytes: 400 * 1024 * 1024,
};

export function parseArgs(argv) {
  const o = { ...DEFAULTS, notify: true, json: false, storageSsh: process.env.STORAGE_WATCH_SSH || "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === "--owner") o.owner = v().toLowerCase();
    else if (a === "--archive") o.archive = v();
    else if (a === "--storage-ssh") o.storageSsh = v();
    else if (a === "--renew-sc") o.renewSc = Number(v());
    else if (a === "--no-notify") o.notify = false;
    else if (a === "--json") o.json = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!/^0x[0-9a-f]{40}$/.test(o.owner)) throw new Error("--owner must be an address");
  if (!(o.renewSc > 0)) throw new Error("--renew-sc must be positive");
  return o;
}

// ---- funding -------------------------------------------------------------------------------------------------------
// The remote half: runs on the storage VM, reads the admin password there, prints one JSON line. Hastings are SC x 1e24.
export const REMOTE_FUNDING = `set -e
P=$(sudo sed -n "3p" /etc/enclave-indexd/indexd.yml | sed -E 's/^\\s*password:\\s*//; s/^"//; s/"$//')
W=$(curl -s -m 20 -u ":$P" http://127.0.0.1:9980/api/wallet)
C=$(curl -s -m 30 -u ":$P" http://127.0.0.1:9980/api/contracts)
unset P
F=$(sudo journalctl -u enclave-indexd --since -2h --no-pager -o cat | grep -c "not enough funds" || true)
A=$(systemctl is-active enclave-indexd || true)
python3 -c '
import json,sys
w=json.loads(sys.argv[1]); c=json.loads(sys.argv[2])
print(json.dumps({"active":sys.argv[4],"spendableH":w.get("spendable","0"),"contracts":len(c),
  "good":sum(1 for x in c if x.get("good") is True),"fundingRefusals2h":int(sys.argv[3])}))' "$W" "$C" "$F" "$A"`;

export function judgeFunding(f, renewSc) {
  const spendable = Number(BigInt(f.spendableH || "0") / 10n ** 20n) / 1e4;   // SC, 4 decimals
  const need = f.good * renewSc;
  const problems = [];
  if (f.active !== "active") problems.push(`the Sia indexer is ${f.active || "not running"}: nothing renews contracts`);
  if (f.fundingRefusals2h > 0) problems.push(`${f.fundingRefusals2h} contract renewal(s) refused for lack of funds in the last 2 h: stored data is being lost`);
  if (spendable < need) problems.push(`the Sia wallet has ${spendable.toFixed(1)} SC; the next renewal round needs about ${need} SC (${f.good} good contracts x ${renewSc} SC)`);
  return { spendable, need, problems };
}

async function checkFunding(o) {
  if (!o.storageSsh) return { skipped: "no --storage-ssh", problems: [] };
  const argv = o.storageSsh.trim().split(/\s+/);
  let out;
  try { out = (await run(argv[0], [...argv.slice(1), REMOTE_FUNDING], { timeout: 120_000, maxBuffer: 1 << 20 })).stdout; }
  catch (e) { return { problems: [`the storage VM could not be read (${String(e.message).split("\n")[0].slice(0, 160)}): Sia funding is unknown`] }; }
  const line = out.trim().split("\n").pop();
  let f; try { f = JSON.parse(line); } catch { return { problems: [`the storage VM answered something unreadable: ${line.slice(0, 120)}`] }; }
  return { ...f, ...judgeFunding(f, o.renewSc) };
}

// ---- images --------------------------------------------------------------------------------------------------------
const CATALOG_ABI = "function getVersion(bytes32,uint256) view returns ((string cid,string version,uint32 vramMb,uint32 gpuGflops,uint32 memMb,uint32 cpuGflops,uint64 createdAt,bool verified,bool yanked,string ports,uint8 approval,string config))";

// where an image lives: a whole-VM version's manifest (bafkrei…, with an image.manifest in its config) on the VM
// download store; everything else on ipfs.enclave.host
export function imageUrl(o, cid, config) {
  let manifest = null; try { manifest = JSON.parse(config || "{}")?.image?.manifest?.cid || null; } catch {}
  if (manifest === cid) return `${o.vmStore}/${cid}`;
  return `${o.ipfs}/ipfs/${cid}`;
}

async function liveImages(o) {
  const res = await fetch(`${o.api}/v1/deployments?owner=${o.owner}`, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`the deployment list answered ${res.status}`);
  const rows = (await res.json()).data.filter((d) => d.status !== "stopped");
  const { createPublicClient, http, parseAbi } = await import("viem");
  const pc = createPublicClient({ transport: http(o.rpc, { retryCount: 3 }) });
  const abi = parseAbi([CATALOG_ABI]), out = [];
  for (const d of rows) {
    const m = /^catalog:\/\/(0x[0-9a-f]{64})\/(\d+)$/.exec(d.image?.reference || "");
    if (!m) continue;
    const v = await pc.readContract({ address: o.catalog, abi, functionName: "getVersion", args: [m[1], BigInt(m[2])] });
    out.push({ id: d.id, status: d.status, version: v.version, cid: v.cid, url: imageUrl(o, v.cid, v.config) });
  }
  return out;
}

async function answers(url) {
  try { const r = await fetch(url, { headers: { range: "bytes=0-0" }, signal: AbortSignal.timeout(60_000) }); await r.arrayBuffer(); return r.status === 200 || r.status === 206; }
  catch { return false; }
}

// the CID of bytes as `ipfs add --cid-version 1` makes it (what the gateway and the catalog name)
async function cidOf(file) {
  try { return (await run("ipfs", ["add", "--only-hash", "-Q", "--cid-version", "1", file], { timeout: 120_000 })).stdout.trim(); }
  catch { return null; }
}

async function archive(o, img) {
  const dest = path.join(o.archive, img.cid);
  if (fs.existsSync(dest)) return "kept";
  const r = await fetch(img.url, { signal: AbortSignal.timeout(600_000) });
  if (!r.ok) return `not archived (${r.status})`;
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > o.maxArchiveBytes) return "too large to archive";
  fs.mkdirSync(o.archive, { recursive: true });
  const tmp = `${dest}.part`; fs.writeFileSync(tmp, buf);
  // a whole-VM manifest is a raw block (bafkrei = sha256 of the bytes); a WASM image is checked by its IPFS CID
  const ok = img.cid.startsWith("bafkrei") ? true : (await cidOf(tmp)) === img.cid;
  if (!ok) { fs.rmSync(tmp); return "NOT archived: the bytes do not hash to the CID"; }
  fs.renameSync(tmp, dest);
  fs.appendFileSync(path.join(o.archive, "INDEX.tsv"), `${new Date().toISOString()}\t${img.cid}\t${img.version}\t${img.id}\t${buf.length}\t${crypto.createHash("sha256").update(buf).digest("hex")}\n`);
  return "archived";
}

async function notify(o, title, body) {
  if (!o.notify) return;
  try { await run("notify-send", ["-u", "critical", "-a", "Enclave storage watch", title, body], { timeout: 10_000 }); } catch { /* no desktop session */ }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const report = { at: new Date().toISOString(), problems: [] };
  report.funding = await checkFunding(o);
  report.problems.push(...report.funding.problems);
  try {
    report.images = await liveImages(o);
    for (const img of report.images) {
      img.ok = await answers(img.url);
      if (!img.ok) report.problems.push(`${img.id.slice(0, 10)} (${img.version}) runs an image that does not answer: ${img.cid}`);
      else img.archive = await archive(o, img);
    }
  } catch (e) { report.problems.push(`the live images could not be checked: ${String(e.message).slice(0, 160)}`); }
  if (o.json) console.log(JSON.stringify(report, null, 1));
  else {
    const f = report.funding;
    console.log(`[storage-watch] funding: ${f.skipped || `${f.spendable?.toFixed?.(1)} SC spendable, ~${f.need} SC for the next renewals, ${f.good}/${f.contracts} good contracts, ${f.fundingRefusals2h} funding refusals in 2 h`}`);
    for (const i of report.images || []) console.log(`[storage-watch] image ${i.id.slice(0, 10)} ${i.version}: ${i.ok ? "answers" : "MISSING"}${i.archive ? `, ${i.archive}` : ""}`);
    for (const p of report.problems) console.log(`[storage-watch] PROBLEM: ${p}`);
    if (!report.problems.length) console.log("[storage-watch] all in order");
  }
  // a desktop notification when the set of problems changes, and again every 6 h while it stays (the journal has each run)
  const stateFile = path.join(o.archive, ".watch-state.json");
  let last = {}; try { last = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
  const key = report.problems.map((p) => p.replace(/[0-9]+(\.[0-9]+)? SC/g, "N SC").replace(/[0-9]+ contract renewal/g, "N contract renewal")).join("\n");
  if (report.problems.length && (key !== last.key || Date.now() - (last.at || 0) > 6 * 3600_000)) {
    await notify(o, `Enclave storage: ${report.problems.length} problem(s)`, report.problems.join("\n"));
    last = { key, at: Date.now() };
  } else if (!report.problems.length) last = {};
  try { fs.mkdirSync(o.archive, { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(last)); } catch {}
  process.exitCode = report.problems.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(`[storage-watch] failed: ${e.message}`); process.exitCode = 2; });
