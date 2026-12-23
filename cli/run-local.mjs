// cli/run-local.mjs - `enclave run`: one app, one lightweight confidential guest, on THIS machine.
//
// The same per-app tier a host runs in production (isolation/m2 + isolation/m4), driven for one developer with
// no chain, relay or marketplace in the path:
//
//   app (wasm component | bundle | cargo crate)
//     -> contract bundle            isolation/contract/cmd/bundle      (AppID = sha256 of the bundle)
//     -> measured guest image       isolation/m4/build-app-guest.sh    (prints the launch measurement to expect)
//     -> SEV-SNP guest              isolation/m2/run-domain.sh start   (its own transient systemd user unit)
//     -> loopback TCP -> vsock 443  isolation/m2/fwd
//     -> attested, key-pinned URL   cli/connect.mjs (guestVerifier + startConnect)
//
// Nothing here claims a deployment: the report's HOST_DATA is zero, so the guest is verified `unbound` - by its
// launch measurement, its AppID and the chip's signature, not by an on-chain id. That is the right check for a
// developer's own machine and the wrong one for anything a third party relies on.
//
// An app that needs a model (eyesoff-ai) gets three more things, each the per-app tier's own mechanism:
//   config    --config FILE: the app's PUBLIC config rides in the measured bundle (manifest configBase64), so it is
//             part of the AppID; a front built for local runs (ISOLATION_LOCAL_RUN=1, -tags localrun) hands it to
//             the app as ENCLAVE_CONFIG. No relay, no owner bootstrap.
//   volumes   --volume NAME[=DIR]: a dm-verity model volume (metal/volumes.mjs build) attached read-only; its root
//             is pinned in the image's measured table and the guest verifies every block it reads.
//   runtime   --nn-runtime DIR: a wasmtime with wasi-nn and the ggml CPU backend, proved by
//             isolation/m4/probe-nn-ggml.sh before it goes into the image. Inference runs on the guest's CPUs.
//   shield    --shield: Enclave Shield for that model. The model still runs on the guest's CPUs, with the shielded
//             ggml backend loaded; its dense matrix products go to an untrusted worker on a HOST GPU under one-time
//             pads, and every reply is verified in the guest. The backend, the model's calibration and a one-route
//             broker go into the measured image; the worker is started here on its own vsock port and is not part
//             of the measurement (it only ever sees masked data).
// All three change the launch measurement (and the config changes the AppID); the command prints what to expect.
//
// Backends. `snp` is the only one built: a Linux host with SEV-SNP enabled. Windows has the same shape in
// windows/vbslike (one Hyper-V partition per app) and is not wired to this command yet. A Linux host without SNP
// has no attestable backend an ordinary machine can run (the Linux Shield host needs its own measured boot), so
// this refuses there instead of quietly starting a plain KVM guest: PRODUCT.md, "There is no plain tier".
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectDevices, readPaths, choosePath, planTiers, modelBytes } from './engine-paths.mjs';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const stateRoot = () => path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'enclave', 'run');
const cacheRoot = () => path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'enclave', 'run');

// Which backend can this machine run? Returns { backend } or { backend: null, why }.
export function detectBackend({ platform = process.platform, readFile = fs.readFileSync, access = fs.accessSync, exists = fs.existsSync } = {}) {
  if (platform === 'win32')
    return { backend: null, why: 'Windows runs one Hyper-V partition per app (windows/vbslike); `enclave run` does not drive it yet' };
  if (platform !== 'linux') return { backend: null, why: `no confidential guest backend on ${platform}` };
  let snp = '';
  try { snp = String(readFile('/sys/module/kvm_amd/parameters/sev_snp', 'utf8')).trim(); } catch { /* not an AMD KVM host */ }
  // the owner's system on a Linux Shield host (docs/design/linux-shield-local-run.md): the host image's hostd starts the
  // guest and reports for it under the key its TPM-attested boot made; this machine builds it and checks that report
  if (snp !== 'Y' && snp !== '1' && exists('/dev/virtio-ports/enclave.owner')) return { backend: 'linux-host' };
  if (snp !== 'Y' && snp !== '1')
    return { backend: null, why: 'SEV-SNP is not enabled on this host (kvm_amd sev_snp), and a plain KVM guest would be unattested: Enclave has no plain tier' };
  try { access('/dev/sev', fs.constants.R_OK | fs.constants.W_OK); }
  catch { return { backend: null, why: '/dev/sev is not accessible to this user: run `sudo bash metal/host-setup.sh` once (adds the kvm group rule)' }; }
  return { backend: 'snp' };
}

const sh = (root, argv, { env, input } = {}) => {
  const r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: 'utf8', env: { ...process.env, ...env }, input, maxBuffer: 64 << 20 });
  if (r.error) throw new Error(`${argv[0]}: ${r.error.message}`);
  return r;
};
const must = (root, argv, what, opts) => {
  const r = sh(root, argv, opts);
  if (r.status !== 0) throw new Error(`${what} failed (exit ${r.status ?? r.signal}):\n${(r.stderr || r.stdout || '').trim().split('\n').slice(-12).join('\n')}`);
  return r.stdout;
};

function needTools(root, backend = 'snp') {
  const missing = [];
  for (const t of backend === 'linux-host' ? ['go', 'systemd-run', 'qemu-nbd'] : ['go', 'qemu-system-x86_64', 'systemd-run']) if (sh(root, ['sh', '-c', `command -v ${t}`]).status !== 0) missing.push(t);
  if (backend === 'snp' && !fs.existsSync(path.join(os.homedir(), '.local', 'bin', 'sev-snp-measure')) && sh(root, ['sh', '-c', 'command -v sev-snp-measure']).status !== 0)
    missing.push('sev-snp-measure (pip install --user sev-snp-measure)');
  if (missing.length) throw new Error(`\`enclave run\` needs: ${missing.join(', ')}  (docs/network/cold-host.md lists a host's prerequisites)`);
  for (const f of ['isolation/m4/build-app-guest.sh', 'isolation/m2/run-domain.sh', 'isolation/m2/fwd', 'isolation/contract/cmd/bundle'])
    if (!fs.existsSync(path.join(root, f))) throw new Error(`${f} is missing: run this from an enclave repository checkout (or pass --repo)`);
}

// The two small Go tools, built once per checkout state into the cache.
function buildTools(root, log) {
  const bin = path.join(cacheRoot(), 'bin'); fs.mkdirSync(bin, { recursive: true });
  const goEnv = { CGO_ENABLED: '0' };
  log('building the bundle and forwarder tools');
  must(path.join(root, 'isolation', 'contract'), ['go', 'build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=', '-o', path.join(bin, 'bundle'), './cmd/bundle'], 'building the bundle tool', { env: goEnv });
  must(path.join(root, 'isolation', 'm2'), ['go', 'build', '-trimpath', '-o', path.join(bin, 'fwd'), './fwd'], 'building the forwarder', { env: goEnv });
  must(path.join(root, 'isolation', 'm2'), ['go', 'build', '-trimpath', '-o', path.join(bin, 'local-forward'), './cmd/local-forward'], 'building the route forwarder', { env: goEnv });
  return { bundle: path.join(bin, 'bundle'), fwd: path.join(bin, 'fwd'), forward: path.join(bin, 'local-forward') };
}

// app -> a contract bundle in W. `input` is a .bundle, a .wasm component, or a cargo crate directory.
function toBundle({ root, tools, input, W, name, mem, vcpus, configFile, log }) {
  const src = path.resolve(input);
  if (!fs.existsSync(src)) throw new Error(`no such app: ${input}`);
  const out = path.join(W, 'app.bundle');
  let wasm = src;
  if (fs.statSync(src).isDirectory()) {
    if (!fs.existsSync(path.join(src, 'Cargo.toml'))) throw new Error(`${input} is a directory without a Cargo.toml: give a .wasm component, a .bundle, or a crate`);
    log(`building ${path.basename(src)} for wasm32-wasip2 (cargo)`);
    const target = path.join(W, 'target');
    must(src, ['cargo', 'build', '--release', '--target', 'wasm32-wasip2', '--target-dir', target], 'cargo build');
    const dir = path.join(target, 'wasm32-wasip2', 'release');
    const found = fs.readdirSync(dir).filter((f) => f.endsWith('.wasm'));
    if (found.length !== 1) throw new Error(`expected one .wasm in ${dir}, found ${found.length}`);
    wasm = path.join(dir, found[0]);
  } else if (src.endsWith('.bundle')) {
    if (configFile) throw new Error('a ready-made bundle already fixes its config: give the .wasm (or crate) with --config/--volume instead');
    fs.copyFileSync(src, out);
    return out;
  }
  must(root, [tools.bundle, 'build', '-label', name, '-cpu', String(100 * vcpus), '-mem', String(mem), '-vcpus', String(vcpus),
    ...(configFile ? ['-config', configFile] : []), wasm, out], 'building the app bundle');
  return out;
}

const readMeta = (name) => { try { return JSON.parse(fs.readFileSync(path.join(stateRoot(), name, 'meta.json'), 'utf8')); } catch { return null; } };
const unitActive = (unit) => !!unit && spawnSync('systemctl', ['--user', 'is-active', '-q', unit]).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(file, re, ms, alive) {
  const end = Date.now() + ms;
  for (;;) {
    let text = ''; try { text = fs.readFileSync(file, 'latin1'); } catch { /* not written yet */ }
    const m = re.exec(text); if (m) return m;
    if (Date.now() > end || (alive && !alive())) return null;
    await sleep(100);
  }
}

// AMD collateral for THIS chip: its VCEK and a TCB floor. Fetched once (vcek-prep.mjs asks AMD's key server for the
// certificate of the chip id in the report) and cached; the floor is the chip's own reported TCB, which is what a
// developer's own machine can honestly require of itself.
async function collateral({ root, origin, measurement, appId, W, log }) {
  const dir = path.join(cacheRoot(), 'collateral'); fs.mkdirSync(dir, { recursive: true });
  const have = () => ['vcek.der', 'min-tcb.json', 'product'].every((f) => fs.existsSync(path.join(dir, f)));
  if (!have()) {
    log("fetching this chip's certificate from AMD's key server (once; cached afterwards)");
    const doc = path.join(W, 'probe.doc.json');
    sh(root, ['node', 'isolation/m2/client.mjs', origin, '--measurement', measurement, '--app-sha', appId, '--no-kds', '--save', doc]);   // expected to reject: no VCEK yet
    if (!fs.existsSync(doc)) throw new Error('the guest returned no attestation document');
    const out = must(root, ['node', 'isolation/m2/vcek-prep.mjs', doc, dir], 'preparing the AMD collateral');
    const product = /^product (\S+)/m.exec(out)?.[1];
    if (!product) throw new Error(`could not read the chip's product line:\n${out}`);
    fs.writeFileSync(path.join(dir, 'product'), product + '\n');
  }
  const product = fs.readFileSync(path.join(dir, 'product'), 'utf8').trim();
  const { amdChain } = await import('./roots.mjs');   // carried by the CLI, checked against the pinned ARK
  return { product, vcek: fs.readFileSync(path.join(dir, 'vcek.der')), amdChain: { [product]: amdChain(product) },
    minTcb: JSON.parse(fs.readFileSync(path.join(dir, 'min-tcb.json'), 'utf8')), crl: await amdCrl(dir, product, log) };
}

// AMD's revocation list for the product's ASK and VCEKs, from the same key server the VCEK came from; a day old at most.
// Its signature is checked by whoever uses it (against the pinned ARK). Unreachable: the last copy, or none.
async function amdCrl(dir, product, log) {
  const f = path.join(dir, `crl-${product}.der`);
  const age = fs.existsSync(f) ? Date.now() - fs.statSync(f).mtimeMs : Infinity;
  if (age > 24 * 3600 * 1000) {
    try {
      const r = await fetch(`https://kdsintf.amd.com/vcek/v1/${product}/crl`, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length < 64 || b.length > 256 * 1024 || b[0] !== 0x30) throw new Error('not a DER CRL');
      fs.writeFileSync(f + '.tmp', b); fs.renameSync(f + '.tmp', f);
    } catch (e) { log(`AMD CRL for ${product} not refreshed (${e.message})${fs.existsSync(f) ? '; using the last copy' : ''}`); }
  }
  return fs.existsSync(f) ? fs.readFileSync(f) : null;
}

// A card's confidential-computing attestation over `nonce`: its evidence through NVML (cli/tools/gpu-evidence.c, built
// once into the cache), NVIDIA's reference measurements for its driver and VBIOS (the RIM service, cached), and the
// verdict of cli/nvidia-gpu.mjs. A card without CC mode answers { cc: false } and its reason.
async function gpuAttest(uuid, nonce, log = () => {}) {
  if (!uuid) return { cc: false, reason: 'no card' };
  let tool; try { tool = evidenceTool('gpu-evidence'); } catch (e) { return { cc: false, reason: e.message }; }
  const r = spawnSync(tool, [uuid, nonce], { encoding: 'utf8', timeout: 30000 });
  let ev; try { ev = JSON.parse(r.stdout); } catch { return { cc: false, reason: `the NVML helper failed: ${(r.stderr || '').trim()}` }; }
  const bus = { pci: ev.pci || null, links: ev.links || [] };
  if (!ev.report) return { cc: false, uuid, state: ev.cc || null, reason: ev.error || 'no attestation report', ...bus };
  const G = await import('./nvidia-gpu.mjs');
  const certChain = Buffer.from(ev.certChain, 'base64').toString('utf8');
  let p; try { p = G.parseReport(Buffer.from(ev.report, 'hex')); } catch (e) { return { cc: true, uuid, state: ev.cc, verdict: { status: 'rejected', reasons: [e.message], omissions: [] } }; }
  const rims = {};
  for (const [k, id] of Object.entries(G.rimIds(p))) { const x = await nvidiaRim(id, log); if (x) rims[k] = x; }
  const verdict = G.verifyGpu({ report: ev.report, certChain, nonce: Buffer.from(nonce, 'hex'), rims });
  await (await import('./nvidia-ocsp.mjs')).revoke(verdict);
  // devtools mode or a non-production environment is CC in name only: never a pass
  if (verdict.status === 'verified' && (ev.cc?.devtools !== 0 || ev.cc?.environment !== 2)) {
    verdict.status = 'rejected'; verdict.reasons.push(`CC is in ${ev.cc?.devtools ? 'devtools mode' : 'a non-production environment'}, which lets the host inspect the GPU`);
  }
  return { cc: true, uuid, state: ev.cc, verdict, evidence: { report: ev.report, certChain }, ...bus, opaque32: p.opaque[32] ? p.opaque[32].toString('hex') : null };
}

// the small C helpers that read NVIDIA evidence (cli/tools/*.c), built once into the cache with the host's cc
function evidenceTool(name) {
  const tool = path.join(cacheRoot(), 'bin', name), src = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tools', name + '.c');
  if (!fs.existsSync(tool) || fs.statSync(tool).mtimeMs < fs.statSync(src).mtimeMs) {
    fs.mkdirSync(path.dirname(tool), { recursive: true });
    const b = spawnSync('cc', ['-O2', '-o', tool + '.tmp', src, '-ldl'], { encoding: 'utf8' });
    if (b.status !== 0) throw new Error(`could not build ${name}: ${(b.stderr || '').trim().split('\n').pop()}`);
    fs.renameSync(tool + '.tmp', tool);
  }
  return tool;
}
// a reference integrity manifest from NVIDIA's RIM service, cached by id (its signature is checked where it is used)
async function nvidiaRim(id, log) {
  if (!id || !/^NV_(GPU|SWITCH)_[A-Z0-9_.]+$/i.test(id)) return null;
  const G = await import('./nvidia-gpu.mjs');
  const dir = path.join(cacheRoot(), 'nvidia-rim'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, id + '.xml');
  if (!fs.existsSync(f)) {
    try {
      const res = await fetch(G.RIM_SERVICE + id, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      fs.writeFileSync(f, Buffer.from((await res.json()).rim, 'base64'));
    } catch (e) { log(`NVIDIA RIM ${id} not fetched (${e.message})`); return null; }
  }
  return fs.readFileSync(f, 'utf8');
}
// Every NVSwitch on this host, over `nonce` (NSCQ, cli/tools/switch-evidence.c): each verified on its own, and required to
// be in trusted-NVLink mode and locked, as NVIDIA's PPCIe verifier requires.
async function switchAttest(nonce, log = () => {}) {
  let tool; try { tool = evidenceTool('switch-evidence'); } catch (e) { return { switches: [], reason: e.message }; }
  const r = spawnSync(tool, [nonce], { encoding: 'utf8', timeout: 60000 });
  let ev; try { ev = JSON.parse(r.stdout); } catch { return { switches: [], reason: `the NSCQ helper failed: ${(r.stderr || '').trim()}` }; }
  const G = await import('./nvidia-gpu.mjs');
  const out = [];
  for (const sw of ev.switches || []) {
    if (!sw.report || !sw.certChain) { out.push({ uuid: sw.uuid, verdict: { status: 'rejected', reasons: ['the switch gave no attestation report'], omissions: [] } }); continue; }
    let p; try { p = G.parseReport(Buffer.from(sw.report, 'hex')); } catch (e) { out.push({ uuid: sw.uuid, verdict: { status: 'rejected', reasons: [e.message], omissions: [] } }); continue; }
    const bios = await nvidiaRim(G.switchRimId(p), log);
    const verdict = G.verifySwitch({ report: sw.report, certChain: Buffer.from(sw.certChain, 'base64').toString('utf8'), nonce: Buffer.from(nonce, 'hex'), rims: bios ? { bios } : {} });
    await (await import('./nvidia-ocsp.mjs')).revoke(verdict);
    if (verdict.status === 'verified' && !((sw.tnvl & 1) && (sw.tnvl & 2))) { verdict.status = 'rejected'; verdict.reasons.push(`the switch is not in locked trusted-NVLink mode (pcie_mode ${sw.tnvl})`); }
    out.push({ uuid: sw.uuid, tnvl: sw.tnvl, verdict, report: sw.report });
  }
  return { switches: out, reason: ev.error || null };
}

// What the host says about a card, from its own driver: name, driver, memory. A host statement, not a hardware report.
function gpuInfo(uuid) {
  if (!uuid) return null;
  const r = spawnSync('nvidia-smi', ['--query-gpu=uuid,name,driver_version,memory.total,pci.bus_id', '--format=csv,noheader,nounits', '-i', uuid], { encoding: 'utf8', timeout: 10000 });
  const [u, name, driver, mem, bus] = (r.stdout || '').trim().split(/\s*,\s*/);
  return u ? { uuid: u, name, driver, memoryMiB: Number(mem) || null, pciBus: bus } : { uuid };
}

// "NAME:PORT=HOST:PORT[,…]" -> [{ name, port, target }]: the app reaches NAME:PORT, the host connects it to HOST:PORT
// What the plain engine's wasmtime runs: nothing. The process exists for its preloaded model (ENCLAVE_NN_SERVE), and
// this module sleeps an hour at a time so that it stays up.
const PLAIN_IDLE_WAT = `(module
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    (i32.store (i32.const 16) (i32.const 1))
    (i64.store (i32.const 24) (i64.const 3600000000000))
    (loop $l
      (drop (call $poll (i32.const 0) (i32.const 64) (i32.const 1) (i32.const 128)))
      (br $l))))
`;

export function parseForwards(spec) {
  return String(spec || '').split(',').map((v) => v.trim()).filter(Boolean).map((v) => {
    const m = /^([a-z0-9][a-z0-9.-]{0,252}):(\d{1,5})=([^=\s]+:\d{1,5})$/.exec(v);
    if (!m || +m[2] < 1 || +m[2] > 65535) throw new Error(`--forward takes NAME:PORT=HOST:PORT, not "${v}"`);
    return { name: m[1], port: +m[2], target: m[3] };
  });
}

// ---- model volumes ---------------------------------------------------------------------------------------------------
export const volumeStore = () => process.env.METAL_VOLUME_STORE || '/vm/enclave-volumes';

// "NAME" (looked up in the store) or "NAME=DIR" -> { name, dir }
export function parseVolumes(spec, store = volumeStore()) {
  return String(spec || '').split(',').map((v) => v.trim()).filter(Boolean).map((v) => {
    const at = v.indexOf('='), name = at < 0 ? v : v.slice(0, at), dir = path.resolve(at < 0 ? path.join(store, v) : v.slice(at + 1));
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new Error(`"${name}" is not a model volume name`);
    return { name, dir };
  });
}

// One measured table line per volume: the verity root plus the distribution pin, which covers the image bytes. The
// same manifest sdk/storage/model-volumes.mjs buildDistribution produces, hashed in place (it also writes a copy of
// every chunk, which a 35 GB model does not need here). Cached by path, size and mtime.
export async function volumeRow(root, vol, log) {
  const MV = await import(path.join(root, 'sdk', 'storage', 'model-volumes.mjs'));
  let meta;
  try { meta = JSON.parse(fs.readFileSync(path.join(vol.dir, 'volume.json'), 'utf8')); }
  catch { throw new Error(`${vol.dir} is not a model volume (no volume.json): build one with \`node metal/volumes.mjs build ${vol.name} --src <model dir>\``); }
  if (meta.name !== vol.name) throw new Error(`${vol.dir} holds the volume "${meta.name}", not "${vol.name}"`);
  const img = path.join(vol.dir, meta.image || 'volume.img'), st = fs.statSync(img);
  if (st.size !== meta.imageBytes) throw new Error(`${img} is not the size volume.json states`);
  const cacheDir = path.join(cacheRoot(), 'volumes'); fs.mkdirSync(cacheDir, { recursive: true });
  const key = createHash('sha256').update(`${fs.realpathSync(img)}\0${st.size}\0${st.mtimeMs}\0${meta.verity.root}`).digest('hex');
  const cached = path.join(cacheDir, key + '.json');
  let hashed = null; try { hashed = JSON.parse(fs.readFileSync(cached, 'utf8')); } catch { /* not hashed yet */ }
  if (!hashed) {
    log(`hashing the ${vol.name} volume (${(st.size / 2 ** 30).toFixed(1)} GiB; once, cached afterwards)`);
    const whole = createHash('sha256'), chunks = [], fd = fs.openSync(img, 'r');
    try {
      for (let off = 0; off < st.size; off += MV.CHUNK_BYTES) {
        const n = Math.min(MV.CHUNK_BYTES, st.size - off), buf = Buffer.allocUnsafe(n);
        let got = 0; while (got < n) { const r = fs.readSync(fd, buf, got, n - got, off + got); if (!r) throw new Error('short read'); got += r; }
        whole.update(buf); chunks.push({ sha256: createHash('sha256').update(buf).digest('hex'), size: n });
      }
    } finally { fs.closeSync(fd); }
    hashed = { imageSha256: whole.digest('hex'), chunks };
    fs.writeFileSync(cached, JSON.stringify(hashed));
  }
  const { preload, graph } = MV.preloadOf(meta), v = meta.verity;
  const manifest = { format: MV.DIST_FORMAT, name: meta.name, verity: { alg: v.alg, root: v.root, salt: v.salt, dataBlockSize: v.dataBlockSize,
    hashBlockSize: v.hashBlockSize, dataBlocks: v.dataBlocks, hashStartBlock: v.hashStartBlock }, imageBytes: st.size,
    imageSha256: hashed.imageSha256, chunkBytes: MV.CHUNK_BYTES, chunks: hashed.chunks, preload, graph };
  const { pin } = MV.encodeManifest(manifest);
  return { row: { pin, manifest }, img, root: v.root, bytes: meta.bytes || st.size, MV };
}

// Which cards a process sees, by the build it runs: an engine runtime with backends/libggml-vulkan.so takes Vulkan
// device indices (GGML_VK_VISIBLE_DEVICES), a CUDA one CUDA_VISIBLE_DEVICES entries; a Vulkan Shield worker (a
// shaders/ directory beside it, shielded/worker-vulkan) one Vulkan device index (SHIELDED_VK_DEVICE).
export function runtimeGpuEnv(rt, gpu) {
  return fs.existsSync(path.join(rt, 'backends', 'libggml-vulkan.so')) ? ['-E', `GGML_VK_VISIBLE_DEVICES=${gpu}`, '-E', `LD_LIBRARY_PATH=${rt}`]
    : ['-E', `CUDA_VISIBLE_DEVICES=${gpu}`, '-E', `LD_LIBRARY_PATH=${rt}:${path.join(rt, 'cuda')}`];
}
export function workerGpuEnv(worker, gpu) {
  if (!fs.existsSync(path.join(path.dirname(path.resolve(worker)), 'shaders'))) return ['-E', `CUDA_VISIBLE_DEVICES=${gpu}`];
  if (!/^\d+$/.test(String(gpu))) throw new Error(`--shield-gpu ${gpu}: a Vulkan worker takes one Vulkan device index`);
  return ['-E', `SHIELDED_VK_DEVICE=${gpu}`];
}

// --plain-gpu: the model's plain engine copies on this machine's cards, every session of the model on them (no Shield).
// plain = { gpu: "A,B,C;D,E,F" (';' = one copy per group, ',' = a copy split over those cards), runtime, dir, port,
// sessions, memGb }. A runtime is an engine build (cli/engine-paths.mjs): backends/libggml-vulkan.so takes the cards as
// Vulkan device indices (GGML_VK_VISIBLE_DEVICES, the order vulkaninfo lists them), backends/libggml-cuda.so as
// CUDA_VISIBLE_DEVICES entries. The guest reaches copy i at 127.64.0.(10+i):7411 over its measured routes.
export function plainOnly({ root, W, name, plain, volumes, log = () => {} }) {
  const rt = path.resolve(plain.runtime || '');
  if (!fs.existsSync(path.join(rt, 'wasmtime'))) throw new Error(`--plain-runtime ${rt}: no wasmtime (an engine build's directory)`);
  const vulkan = fs.existsSync(path.join(rt, 'backends', 'libggml-vulkan.so')), cuda = fs.existsSync(path.join(rt, 'backends', 'libggml-cuda.so'));
  if (!vulkan && !cuda) throw new Error(`--plain-runtime ${rt}: no backends/libggml-vulkan.so or backends/libggml-cuda.so`);
  const envFile = path.join(rt, 'engine.env');
  const rtEnv = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l)) : [];
  const hasGguf = (d) => fs.existsSync(d) && fs.readdirSync(d).some((n) => n.endsWith('.gguf'));
  const src = plain.dir ? path.resolve(plain.dir) : hasGguf(volumes[0].dir) ? volumes[0].dir : path.join(volumeStore(), '.src', volumes[0].name);
  if (!hasGguf(src)) throw new Error(`--plain-dir: no .gguf in ${src} (the engine loads the model's files, not the volume image)`);
  const mdir = path.join(W, 'plain-models'), link = path.join(mdir, volumes[0].name);
  fs.rmSync(mdir, { recursive: true, force: true }); fs.mkdirSync(mdir); fs.symlinkSync(src, link);
  fs.writeFileSync(path.join(W, 'plain-idle.wat'), PLAIN_IDLE_WAT);
  const groups = String(plain.gpu).split(';').map((g) => g.trim()).filter(Boolean);
  if (!groups.length || groups.some((g) => !/^[A-Za-z0-9-]+(,[A-Za-z0-9-]+)*$/.test(g))) throw new Error('--plain-gpu takes cards: A,B,C for one copy split over them, ";" between copies');
  if (vulkan && groups.some((g) => !/^\d+(,\d+)*$/.test(g))) throw new Error('--plain-gpu with a Vulkan runtime takes Vulkan device indices (0,1,2;3,4,5)');
  const tcp = sh(root, ['ss', '-ltnH']).stdout || '';
  const sessions = plain.sessions || 8, parks = 6, ctx = Math.max(16384, sessions * 4096);
  const plains = groups.map((gpu, i) => {
    const port = (plain.port || 9714) + i;
    if (new RegExp(`:${port}\\b`).test(tcp)) throw new Error(`TCP port ${port} is already in use on this machine: choose another --plain-port`);
    const unit = i ? `enclave-run-${name}-plain${i + 1}` : `enclave-run-${name}-plain`, plog = path.join(W, i ? `plain-engine-${i + 1}.log` : 'plain-engine.log');
    const args = ['systemd-run', '--user', `--unit=${unit}`, '--collect', '-q', '-p', `MemoryMax=${plain.memGb || 32}G`, '-p', 'MemorySwapMax=0',
      '-p', 'CPUWeight=1000', '-p', `StandardOutput=file:${plog}`, '-p', `StandardError=file:${plog}`,
      ...(vulkan ? ['-E', `GGML_VK_VISIBLE_DEVICES=${gpu}`, '-E', `LD_LIBRARY_PATH=${rt}`] : ['-E', `CUDA_VISIBLE_DEVICES=${gpu}`, '-E', `LD_LIBRARY_PATH=${rt}:${path.join(rt, 'cuda')}`]),
      '-E', `ENCLAVE_GGML_BACKEND_DIR=${path.join(rt, 'backends')}`, '-E', 'ENCLAVE_GGML_N_GPU_LAYERS=-1', '-E', 'ENCLAVE_GGML_N_THREADS=4', '-E', 'ENCLAVE_GGML_N_THREADS_BATCH=8',
      '-E', `ENCLAVE_GGML_N_CTX=${ctx}`, '-E', `ENCLAVE_GGML_MAX_SESSIONS=${sessions}`, '-E', `ENCLAVE_GGML_PARK_SLOTS=${parks}`, '-E', 'ENCLAVE_GGML_POOLED=1',
      '-E', 'ENCLAVE_GGML_LAZY_MODE=off', '-E', 'ENCLAVE_GGML_LOAD_MODE=none', '-E', `ENCLAVE_NN_SERVE=127.0.0.1:${port}`, ...rtEnv.flatMap((e) => ['-E', e]),
      path.join(rt, 'wasmtime'), 'run', '-S', 'nn', '-S', `nn-graph=ggml::${link}`, path.join(W, 'plain-idle.wat')];
    return { unit, args, log: plog, gpu, port, tier: 'primary' };
  });
  log(`plain engine copies of ${volumes[0].name}: ${groups.map((g) => `[${g}]`).join(' ')} (${vulkan ? 'Vulkan' : 'CUDA'}, unmasked: this machine sees the tokens)`);
  const forwards = groups.map((g, i) => ({ name: i ? `enclave-plain-gpu${i + 1}` : 'enclave-plain-gpu', port: 7411, target: `127.0.0.1:${plains[i].port}` }));
  // the switch file the guest's runtime checks before each session (wasmtime-nn-remote.patch): /rt/plain-local is
  // always there, so every session opens on a copy
  const envLines = [`ENCLAVE_NN_PLAIN_ADDR=${groups.map((g, i) => `127.64.0.${10 + i}:7411`).join(',')}`, `ENCLAVE_NN_PLAIN_SLOTS=${sessions}`,
    `ENCLAVE_NN_PLAIN_MODELS=${volumes[0].name}`, 'ENCLAVE_NN_PLAIN_FILE=/rt/plain-local',
    `ENCLAVE_GGML_MAX_SESSIONS=${sessions * groups.length}`, `ENCLAVE_GGML_N_CTX=${ctx}`, `ENCLAVE_GGML_PARK_SLOTS=${parks}`];
  return { plains, forwards, envLines, gpu: plain.gpu };
}

// The launch on a Linux Shield host (docs/design/linux-shield-local-run.md): this machine is the owner's system, a guest
// of the host image. The image already built here goes to hostd over the owner port with a spec of its ports and
// volumes; hostd boots it and relays vsock between it and this machine. Here: the volumes' NBD exports, the route
// forwarder (the guest's routes arrive from the host, CID 2) and the front forwarder (loopback TCP -> the host's relay).
async function startOnLinuxHost({ root, W, name, tag, tools, img, volLines, routeArgs, plains, lhBoot, mem, vcpus, appId, measurement, input, volumes, cfg, hostImages, shield = null, log }) {
  const LH = await import('./linuxhost-local.mjs');
  const busyV = sh(root, ['ss', '-lH', '--vsock']).stdout || '', busyT = sh(root, ['ss', '-ltnH']).stdout || '';
  const free = (start, busy) => { let p = start; while (new RegExp(`:${p}\\b`).test(busy)) p++; return p; };
  const vols = [], fwdRoutes = [...(routeArgs || [])];
  let vport = free(19700, busyV), tport = free(10809, busyT);
  for (const line of String(volLines || '').trim().split('\n').filter(Boolean)) {
    const [serial, file] = line.split(' ');
    vols.push({ serial, port: vport, tcp: tport, file, unit: `enclave-run-${name}-nbd${vols.length}` });
    fwdRoutes.push('-route', `${vport}=127.0.0.1:${tport}`);
    vport = free(vport + 1, busyV); tport = free(tport + 1, busyT);
  }
  const routes = []; for (let i = 0; i < (routeArgs || []).length; i += 2) routes.push(Number(routeArgs[i + 1].split('=')[0]));
  // Shield: the guest's broker dials the host's vsock port of the worker (CID 2); the host relays it here, where the
  // forwarder hands it to the worker's TCP port of the same number
  if (shield) { routes.push(shield.port); fwdRoutes.push('-route', `${shield.port}=127.0.0.1:${shield.port}`); }
  const frontPort = free(20443, busyV);
  const spec = { memoryMiB: mem, cpus: vcpus, frontPort, routes, volumes: vols.map((v) => ({ serial: v.serial, port: v.port })) };
  const units = [];
  const unit = (u, args, logFile) => { spawnSync('systemctl', ['--user', 'stop', u]); must(root, ['systemd-run', '--user', `--unit=${u}`, '--collect', '-q',
    '-p', `StandardOutput=file:${logFile}`, '-p', `StandardError=file:${logFile}`, ...args], `starting ${u}`); units.push(u); };
  // the owner's side first, so the guest finds its volumes and routes as it boots
  for (const v of vols) unit(v.unit, ['qemu-nbd', '--read-only', '--persistent', '--shared=4', '--format=raw', '--bind=127.0.0.1', `--port=${v.tcp}`, v.file], path.join(W, `${v.unit}.log`));
  const routeUnit = `enclave-run-${name}-routes`;
  if (fwdRoutes.length) unit(routeUnit, [tools.forward, '-cid', String(LH.HOST_CID), ...fwdRoutes], path.join(W, 'routes.log'));
  const fwdUnit = `enclave-run-${name}-fwd`, fwdLog = path.join(W, 'fwd.log');
  fs.rmSync(fwdLog, { force: true });
  unit(fwdUnit, [tools.fwd, '-cid', String(LH.HOST_CID), '-port', String(frontPort)], fwdLog);
  const m = await waitFor(fwdLog, /FWD listening 127\.0\.0\.1:(\d+)/, 10000);
  const port = await LH.OwnerPort.open();
  const cleanup = async () => { try { await port.op({ op: 'stop', name }); } catch {} port.close(); for (const u of [...units, ...(shield ? [shield.unit] : [])]) spawnSync('systemctl', ['--user', 'stop', u]); for (const p of plains) spawnSync('systemctl', ['--user', 'stop', p.unit]); };
  try {
    if (!m) throw new Error('the forwarder did not start');
    const hello = await port.op({ op: 'hello' });
    if (!hello.hostKey) throw new Error('this boot of the host has no host key: it signs no reports');
    log(`uploading the guest to the host (${(lhBoot.initrd.length / 2 ** 20).toFixed(0)} MiB image)`);
    await port.put(name, 'kernel', lhBoot.kernel, log);
    await port.put(name, 'initrd', lhBoot.initrd, log);
    await port.put(name, 'cmdline', Buffer.from(lhBoot.cmdline, 'utf8'), log);
    await port.put(name, 'spec.json', Buffer.from(JSON.stringify(spec)), log);
    log(`starting the guest on the Linux Shield host (${vcpus} vCPU, ${mem} MiB)`);
    const l = await port.op({ op: 'launch', name }, undefined, { timeoutMs: 60000 });
    if (l.launch !== measurement) throw new Error(`the host hashed launch ${l.launch.slice(0, 16)}…, not the ${measurement.slice(0, 16)}… built here`);
    const meta = { name, backend: 'linux-host', tag, unit: fwdUnit, cid: l.cid, appId, measurement, mem, vcpus, input: path.resolve(input), repo: root, startedAt: new Date().toISOString(),
      volumes: volumes.map((v) => v.name), config: !!cfg, hostImages, frontPort, fwdUnit, routeUnit: fwdRoutes.length ? routeUnit : null, ownerUnits: units,
      plain: plains.length ? { gpu: plains.map((p) => p.gpu).join(';') } : null, plainUnits: plains.map((p) => p.unit), port: Number(m[1]), origin: `https://127.0.0.1:${m[1]}`,
      shieldUnit: shield?.unit || null, shieldPort: shield?.port ?? null, shield: shield ? { gpu: shield.gpu, vramGb: shield.vramGb, plain: shield.plain } : null };
    fs.writeFileSync(path.join(W, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
    // the guest's console, as hostd has it, copied here as it grows (enclave local logs reads it)
    const serial = path.join(W, `${tag}.serial`); let at = 0; fs.writeFileSync(serial, '');
    const pull = async () => { const r = await port.request({ op: 'console', name, from: at }); if (r.payload.length) { fs.appendFileSync(serial, r.payload); at += r.payload.length; } return r.header; };
    const t0 = Date.now(), limit = volumes.length ? 1800000 : 120000;
    for (;;) {
      const h = await pull(), text = fs.readFileSync(serial, 'latin1');
      if (/DOM serving vsock=443/.test(text)) break;
      if (!h.running) throw new Error(`the guest stopped:\n${text.trim().split('\n').slice(-15).join('\n')}`);
      if (Date.now() - t0 > limit) throw new Error(`the guest did not come up in ${limit / 60000} min:\n${text.trim().split('\n').slice(-15).join('\n')}`);
      await sleep(2000);
    }
    const short = /DOM model volume (\S+): [^\n]*mounted only/.exec(fs.readFileSync(serial, 'latin1'));
    if (short) throw new Error(`the guest mounted ${short[1].replace(/:$/, '')} but did not load it (too little memory): give more --mem`);
    if (shield && !/DOM Shield \(local run\)/.test(fs.readFileSync(serial, 'latin1'))) throw new Error('the guest came up without Shield: see enclave local logs ' + name);
    for (const p of plains) if (!await waitFor(p.log, /wasi-nn: serving /, 900000, () => unitActive(p.unit)))
      throw new Error(`the plain engine on ${p.gpu} did not come up:\n${(() => { try { return fs.readFileSync(p.log, 'utf8').trim().split('\n').slice(-8).join('\n'); } catch { return ''; } })()}`);
    port.close();
    return meta;
  } catch (e) { await cleanup(); throw e; }
}

// Start one app in its own guest. Returns its record once the guest is serving and the forwarder is up; nothing is
// trusted yet (attach() does that).
// ENCLAVE_PLAIN_EXTRA_ENV: ggml CUDA-graph settings for the plain (unmasked, host-side) engine copies, "A=1;B=2". Only the
// graph knobs are accepted. Why it exists (2026-12-19): under many concurrent sessions of varied length, the 35B plain
// copy's captured CUDA graphs (kept 300 s idle, ggml-cuda.cu mm17) filled the V100 until a 4 MiB allocation failed and
// ggml aborted (CUDA error: out of memory, every 10-40 min); GGML_CUDA_DISABLE_GRAPHS=1 or a short
// GGML_CUDA_GRAPH_IDLE_SEC trades a little decode speed for a bounded footprint. Host-side only: not measured.
// ENCLAVE_SHIELD_WORKER_ENV: the Shield worker's yield settings, "A=1;B=2" (host-side, not measured). Why (2026-12-20):
// with Shield off the 35B runs on a plain copy on the worker's card while the smaller models still run masked through
// the worker; its background-mode yield (25% duty while the card's owner is busy) cut a 306M model to 8.7 tok/s
// (42.9 with the card idle). SHIELDED_YIELD=0 gives the masked path full turns.
// ENCLAVE_PLAIN_MODELS_EXTRA="name=dir[;name=dir]": guest volumes the plain (unmasked) copies serve beside the main
// model, each from a host directory holding its .gguf (the engine names a graph after its directory, so name must be
// the volume's). Why (2026-12-20): a 306M model on the masked Shield path shared the busy 35B card through masked
// round trips: 8.7 tok/s under load (12.5 with the worker's yield off) against 43 with the card idle.
// NOT QUALIFIED (2026-12-20): on warden-host's V100-PCIE, which the 35B copy's memory pool fills (~32 GB), the extra
// model loaded but its KV pool could not be allocated later ("llama.cpp context allocation failed - the n_ctx KV pool
// does not fit the share's free VRAM"), so its sessions failed. The speed first reported for it (75-136 tok/s) was the
// 35B answering a stale model name, not the extra model. Use it only on a card with room to spare.
// name=dir@GPU-UUID: the model gets a plain copy of its OWN on that card (cli/plain-router.mjs joins its sessions to
// it), instead of loading beside the main model. For a small model next to a large one that fills its card.
export function plainExtraModels(volumes, raw = process.env.ENCLAVE_PLAIN_MODELS_EXTRA) {
  const out = [];
  for (const kv of String(raw || '').split(';').map((x) => x.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9._-]+)=(\/[^;,\s@]+)(?:@(GPU-[0-9a-fA-F-]+))?$/.exec(kv);
    if (!m) throw new Error(`ENCLAVE_PLAIN_MODELS_EXTRA: ${kv} is not name=/absolute/dir[@GPU-UUID]`);
    const [, name, dir, gpu] = m;
    if (!volumes.some((v) => v.name === name)) throw new Error(`ENCLAVE_PLAIN_MODELS_EXTRA: ${name} is not one of this guest's volumes`);
    if (name === volumes[0].name) throw new Error(`ENCLAVE_PLAIN_MODELS_EXTRA: ${name} is already the main plain model`);
    if (!fs.existsSync(dir) || !fs.readdirSync(dir).some((n) => n.endsWith('.gguf'))) throw new Error(`ENCLAVE_PLAIN_MODELS_EXTRA: no .gguf in ${dir}`);
    out.push(gpu ? { name, dir, gpu } : { name, dir });
  }
  return out;
}

export function shieldWorkerEnv(raw = process.env.ENCLAVE_SHIELD_WORKER_ENV) {
  const out = [];
  for (const kv of String(raw || '').split(';').map((x) => x.trim()).filter(Boolean)) {
    if (!/^(SHIELDED_YIELD|SHIELDED_YIELD_DUTY)=[0-9.]+$/.test(kv))
      throw new Error(`ENCLAVE_SHIELD_WORKER_ENV: ${kv} is not SHIELDED_YIELD=0|1 or SHIELDED_YIELD_DUTY=<0..1>`);
    out.push('-E', kv);
  }
  return out;
}

export function plainExtraEnv(raw = process.env.ENCLAVE_PLAIN_EXTRA_ENV) {
  const out = [];
  for (const kv of String(raw || '').split(';').map((x) => x.trim()).filter(Boolean)) {
    if (!/^(GGML_CUDA_DISABLE_GRAPHS|GGML_CUDA_GRAPH_IDLE_SEC|GGML_CUDA_GRAPH_CHUNK_SIZE)=[0-9A-Za-z_.-]*$/.test(kv))
      throw new Error(`ENCLAVE_PLAIN_EXTRA_ENV: ${kv} is not one of GGML_CUDA_DISABLE_GRAPHS / GGML_CUDA_GRAPH_IDLE_SEC / GGML_CUDA_GRAPH_CHUNK_SIZE=value`);
    out.push('-E', kv);
  }
  return out;
}

export async function start({ root, input, name, mem = null, vcpus = 1, config = null, volumes = [], nnRuntime = null, shield = null, plain = null, hostImages = [], forwards = [], debugConsole = false, log = () => {} }) {
  if (!NAME_RE.test(name)) throw new Error('a name is 1-31 characters of a-z, 0-9 and "-", starting with a letter or digit');
  const be = detectBackend();
  if (!be.backend) throw new Error(`cannot run a confidential guest here: ${be.why}`);
  needTools(root, be.backend);
  if (plain && shield) throw new Error('--plain-gpu runs the model on host cards with Shield off for good; --shield-plain-gpu is the switchable form: not both');
  const prior = readMeta(name);
  if (prior && unitActive(prior.unit)) throw new Error(`"${name}" is already running: enclave local stop ${name}`);
  const W = path.join(stateRoot(), name);
  fs.rmSync(W, { recursive: true, force: true }); fs.mkdirSync(W, { recursive: true, mode: 0o700 }); fs.chmodSync(W, 0o700);   // a config may carry a developer's own keys
  const tools = buildTools(root, log);
  // config + volumes: the config names its volumes (wasm_manager's "volumes" list), so --volume adds to that list
  let cfg = null;
  if (config) {
    try { cfg = JSON.parse(fs.readFileSync(config, 'utf8')); } catch (e) { throw new Error(`--config ${config}: ${e.message}`); }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('--config holds a JSON object');
  }
  const buildEnv = {};
  if (debugConsole) { buildEnv.LOCAL_DEBUG_CONSOLE = '1'; buildEnv.ISOLATION_LOCAL_RUN = '1'; }
  let volLines = '', modelBytes = 0;
  if (volumes.length) {
    if (!nnRuntime) throw new Error('a model volume needs a runtime with the model engine: --nn-runtime DIR (wasmtime, ld-linux-x86-64.so.2, its libraries, backends/libggml-cpu.so)');
    cfg = cfg || {};
    cfg.volumes = [...new Set([...(Array.isArray(cfg.volumes) ? cfg.volumes : []), ...volumes.map((v) => v.name)])];
    const rows = [];
    for (const v of volumes) {
      const r = await volumeRow(root, v, log);
      rows.push(r); modelBytes += r.bytes;
      volLines += `mv${r.root.slice(0, 18)} ${r.img}\n`;
    }
    fs.writeFileSync(path.join(W, 'model-volumes.table'), rows[0].MV.tableText(rows.map((r) => r.row)));
    buildEnv.MODEL_VOLUME_TABLE = path.join(W, 'model-volumes.table');
  }
  if (nnRuntime) {
    const dir = path.resolve(nnRuntime);
    log('checking the model runtime (a real ggml preload on the CPU backend)');
    if (sh(root, ['sh', 'isolation/m4/probe-nn-ggml.sh', dir]).status !== 0)
      throw new Error(`${dir} did not pass isolation/m4/probe-nn-ggml.sh: it needs wasmtime with wasi-nn, ld-linux-x86-64.so.2, the engine libraries and backends/libggml-cpu.so`);
    buildEnv.NN_RUNTIME_DIR = dir;
  }
  // Shield: the backend + calibration + broker into the image, and a worker on the host for this guest alone
  let shieldUnit = null, shieldArgs = null;
  // the cached ring (dominit.c shield_cring_setup): the guest's rings in shared write-back pages instead of the
  // uncached BAR. In an SNP guest an exchange fell from 132-149 us to 31 us (host client on the same worker: 33 us)
  // and Qwen4-35B decode from 13.3 to 20.5 tok/s, 2026-12-18. ENCLAVE_SHIELD_CACHED_RING=0 keeps the BAR rings.
  // On a Linux Shield host the guest runs under the host image and the worker in this machine, a guest of that image
  // too: no memory is shared between them, so there is no ring (cached or not) and the exchanges go over the broker's
  // socket route, relayed by the host (vsock); nor a pad bank disk (the engine mints its pads as it goes).
  const lhost = be.backend === 'linux-host';
  const cachedRing = !lhost && process.env.ENCLAVE_SHIELD_CACHED_RING !== '0';
  let plainUnit = null, plainArgs = null, plainLog = null, plainRouter = null;
  const plains = [];   // one { unit, args, log, gpu, port } per replica of the plain engine
  if (shield) {
    if (volumes.length < 1) throw new Error('--shield masks a model: give its --volume first (further volumes run unmasked on the guest CPUs)');
    if (lhost && shield.bankGb > 0) { log('Linux Shield host: no pad bank disk (the engine mints its pads as it goes)'); shield.bankGb = 0; }
    for (const [k, f] of [['backend', shield.backend], ['calibration', shield.calib], ['worker', shield.worker]])
      if (!f || !fs.existsSync(f)) throw new Error(`--shield: no ${k} at ${f || '(unset)'}`);
    const port = shield.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 9501 || port === 9502) throw new Error('--shield-port is 1024-65535 and never 9501/9502 (the production workers)');
    const busy = sh(root, ['ss', '-lH', '--vsock']).stdout || '';
    if (new RegExp(`:${port}\\b`).test(busy)) throw new Error(`vsock port ${port} is already in use on this host: choose another --shield-port`);
    // compute and refill threads (dominit's SHIELDED_LOCAL_SPEC). With the vCPUs pinned, the team spinning and the ring kept
    // (SHIELDED_SHM_SPIN_US), 10 of 16 measured 19.6-20.1 tok/s, 11 19.3-19.5, 8 17.6-17.9, and 14 stalled one answer for a
    // minute (spinning threads past the vCPUs). Refill threads mint the bank while idle (6: 14.5 TMAC in 70-80 s) and sleep otherwise
    const threads = Math.max(1, Math.min(64, shield.threads || (vcpus >= 12 ? vcpus - 6 : Math.ceil(vcpus / 2))));
    const refill = Math.max(1, Math.min(64, shield.refill || Math.max(1, Math.min(6, vcpus - threads))));
    const reserve = Math.floor(shield.vramGb * 0.9 * 2 ** 30), vram = modelBytes + 4 * 2 ** 30;
    Object.assign(buildEnv, { SHIELD_LOCAL_BACKEND: path.resolve(shield.backend), SHIELD_LOCAL_CALIB: path.resolve(shield.calib),
      SHIELD_LOCAL_SPEC: `${port} ${reserve} ${vram} ${volumes[0].name} ${threads} ${refill}` });
    // --shield-experts N/L: also offload the MoE experts of the first N of the model's L layers (each expert of each
    // layer is its own matrix on the card, with its own pads; the worker then learns which experts a token used).
    // The layers that do not fit are named as local, or the engine would claim them and fall back slowly.
    // Shield off (enclave local shield <name> off) computes on the guest CPUs: the mint threads are idle then, so
    // that path may use nearly all of them
    const envLines = [`SHIELDED_LOCAL_THREADS=${Math.max(2, vcpus - 2)}`,
      // the CPU backend's thread team between the masked exchanges: a decode step is cut into ~250 CPU pieces, and a team
      // that sleeps between them is woken by an IPI each time, a VM exit in an SNP guest (7 -> 10.4 tok/s spinning)
      'OMP_WAIT_POLICY=active', 'GOMP_SPINCOUNT=infinite',
      // the production pad profile (dominit.c shield_large): batched VNNI refills, the vector CRT and ChaCha16 masks, and
      // a deeper ring per group so an answer's first hundred tokens never wait on the bank
      'SHIELDED_REFILL_BATCH=64', 'SHIELDED_REFILL_VECTOR_CRT=1', 'SHIELDED_MASK_CHACHA16=1', 'SHIELDED_REFILL_UNIT=32',
      'SHIELDED_REFILL_COST_PRIORITY=1',
      // 128 pads deep per dense group, 8 when experts are offloaded: with ~15k expert groups the bank row is ~92 MB and deep
      // dense rings kept the refill threads importing through the decode (8.2 tok/s at 128 against 16 at 8, 2026-12-18)
      `SHIELDED_POOL_DEPTH=${shield.experts ? 8 : 128}`,
      // how long the engine waits on the ring before it sends the frame on the socket instead; three misses in a row and
      // it stays on the socket for good (~120 us an exchange against 31). 3 ms was missed while a fresh worker captured
      // its graphs, after every worker restart; a hung worker still falls back, 200 ms later
      'SHIELDED_SHM_SPIN_US=200000'];
    // --shield-plain-gpu: what Shield OFF means. A plain engine on one of the host's cards serves the same model
    // unmasked (the host sees the tokens), and the guest's runtime opens its sessions there while the switch is off
    // (wasmtime-nn-remote.patch). It is reached over the first measured route; without it, off computes on the
    // guest's CPUs.
    if (shield.plain) {
      const pl = shield.plain, rt = path.resolve(pl.runtime);
      if (!fs.existsSync(path.join(rt, 'wasmtime')) || !['cuda', 'vulkan'].some((b) => fs.existsSync(path.join(rt, 'backends', `libggml-${b}.so`))))
        throw new Error(`--shield-plain-runtime ${rt}: no wasmtime with backends/libggml-cuda.so or backends/libggml-vulkan.so`);
      if (pl.draft && !fs.existsSync(pl.draft)) throw new Error(`--shield-plain-draft: no file at ${pl.draft}`);
      // <runtime>/engine.env: the settings that runtime's engine is meant to run with (kernel switches of the build it
      // carries), one NAME=value a line, # for comments; --shield-plain-env adds to them
      const envFile = path.join(rt, 'engine.env');
      const rtEnv = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l)) : [];
      pl.env = [...rtEnv, ...(pl.env || [])];
      const hasGguf = (d) => fs.existsSync(d) && fs.readdirSync(d).some((n) => n.endsWith('.gguf'));
      const src = pl.dir ? path.resolve(pl.dir) : hasGguf(volumes[0].dir) ? volumes[0].dir : path.join(volumeStore(), '.src', volumes[0].name);
      if (!hasGguf(src)) throw new Error(`--shield-plain-dir: no .gguf in ${src} (the host engine loads the model's files, not the volume image)`);
      const tcp = sh(root, ['ss', '-ltnH']).stdout || '';
      if (new RegExp(`:${pl.port}\\b`).test(tcp)) throw new Error(`TCP port ${pl.port} is already in use on this host: choose another --shield-plain-port`);
      // the engine names a graph after its directory: it must be the volume's name
      const mdir = path.join(W, 'plain-models'), link = path.join(mdir, volumes[0].name);
      fs.rmSync(mdir, { recursive: true, force: true }); fs.mkdirSync(mdir); fs.symlinkSync(src, link);
      // ENCLAVE_PLAIN_MODELS_EXTRA: more of the guest's volumes the plain copies load (unmasked, like the main model)
      // (one with @GPU gets a copy of its own instead: ROUTED, below)
      const extraAll = plainExtraModels(volumes), extra = extraAll.filter((x) => !x.gpu), routed = extraAll.filter((x) => x.gpu);
      for (const x of extra) fs.symlinkSync(x.dir, path.join(mdir, x.name));
      const extraGraphs = extra.flatMap((x) => ['-S', `nn-graph=ggml::${path.join(mdir, x.name)}`]);
      fs.writeFileSync(path.join(W, 'plain-idle.wat'), PLAIN_IDLE_WAT);
      // REPLICAS: --shield-plain-gpu A;B is two copies of the model, one per card (a comma inside one, A,B, splits a
      // copy across cards). The guest spreads sessions over them, fewest open first, and packs a card only once every
      // card holds its share (wasmtime-nn-remote.patch, ENCLAVE_NN_PLAIN_ADDR list).
      const groups = String(pl.gpu).split(';').map((g) => g.trim()).filter(Boolean);
      // PARKS: the prefix cache (mm32..mm38) - a finished conversation stays parked, so its next turn branches off it
      // instead of re-reading everything before it. 6 slots, like the fleet's large Shield deployments (dominit.c).
      // They share the sessions' KV pool and are evicted when live sessions need the room: growing the pool for them
      // (57344 tokens) left no card memory for the per-shape compute buffers on a 32 GB card (cudaMalloc failures
      // under 16 chats, 2026-12-18)
      const sessions = shield.sessions || 8, parks = 6, ctx = Math.max(16384, sessions * 4096);
      for (const [i] of groups.entries()) {
        const port = pl.port + i;
        if (i && new RegExp(`:${port}\\b`).test(tcp)) throw new Error(`TCP port ${port} is already in use on this host: choose another --shield-plain-port`);
      }
      // the guest reaches forward i at 127.64.0.(10+i): the plain copies first, then the overflow copies (below)
      const plainFwd = groups.map((g, i) => ({ name: i ? `enclave-plain-gpu${i + 1}` : 'enclave-plain-gpu', port: 7411, target: `127.0.0.1:${pl.port + i}` }));
      envLines.push(`ENCLAVE_NN_PLAIN_ADDR=${groups.map((g, i) => `127.64.0.${10 + i}:7411`).join(',')}`, `ENCLAVE_NN_PLAIN_SLOTS=${sessions}`,
        `ENCLAVE_NN_PLAIN_MODELS=${[volumes[0].name, ...extraAll.map((x) => x.name)].join(',')}`, 'ENCLAVE_NN_PLAIN_FILE=/run/enclave-shield/bypass');
      const overFwd = [];
      for (const [i, gpu] of groups.entries()) {
      const unitName = i ? `enclave-run-${name}-plain${i + 1}` : `enclave-run-${name}-plain`, port = pl.port + i;
      const plog = path.join(W, i ? `plain-engine-${i + 1}.log` : 'plain-engine.log');
      // Few CPU threads and a high CPU weight: every layer is on the card, but the engine's CPU pool still meets at
      // a barrier on each graph, and 32 threads beside a guest minting pads on its vCPUs got preempted there
      // (113-153 tok/s alone, 49-64 right after Shield-on turns, 2026-12-17).
      // LOAD_MODE=none + MemoryLow: the weights go into anonymous memory the cap does not reclaim. Mapped from a USB
      // volume, the 11.5 GB per-layer embedding table (read on the host every token) was evicted under the cap and
      // read from the disk again while generating.
      const args = ['systemd-run', '--user', `--unit=${unitName}`, '--collect', '-q', '-p', `MemoryMax=${pl.memGb}G`, '-p', 'MemorySwapMax=0', '-p', 'MemoryLow=16G',
        '-p', 'CPUWeight=1000', '-E', 'ENCLAVE_GGML_N_THREADS=4', '-E', 'ENCLAVE_GGML_N_THREADS_BATCH=8',
        '-p', `StandardOutput=file:${plog}`, '-p', `StandardError=file:${plog}`, ...runtimeGpuEnv(rt, gpu), ...plainExtraEnv(),
        '-E', `ENCLAVE_GGML_BACKEND_DIR=${path.join(rt, 'backends')}`, '-E', 'ENCLAVE_GGML_N_GPU_LAYERS=-1',
        // SESSIONS: concurrent sequences per copy (--shield-sessions, 8 by default) out of one KV pool of 4096 tokens a
        // session; the hybrid model keeps attention for few layers, so 64k tokens cost about 1.3 GB on the card
        '-E', `ENCLAVE_GGML_N_CTX=${ctx}`, '-E', `ENCLAVE_GGML_MAX_SESSIONS=${sessions}`, '-E', `ENCLAVE_GGML_PARK_SLOTS=${parks}`, '-E', 'ENCLAVE_GGML_POOLED=1', '-E', 'ENCLAVE_GGML_LAZY_MODE=off', '-E', 'ENCLAVE_GGML_LOAD_MODE=none',
        // a draft model for speculative decode (the app's "draft":"mtp" drives it): 78 -> 106-136 tok/s on the 35B
        ...(pl.draft ? ['-E', `ENCLAVE_GGML_DFLASH2=${path.resolve(pl.draft)}`, '-E', 'ENCLAVE_GGML_DFLASH2_NGL=99', '-E', 'ENCLAVE_GGML_N_RS_SEQ=3'] : []),
        '-E', `ENCLAVE_NN_SERVE=127.0.0.1:${port}`, ...(pl.env || []).flatMap((e) => ['-E', e]),
        path.join(rt, 'wasmtime'), 'run', '-S', 'nn', '-S', `nn-graph=ggml::${link}`, ...extraGraphs, path.join(W, 'plain-idle.wat')];
      plains.push({ unit: unitName, args, log: plog, gpu, port });
      }
      // ROUTED (ENCLAVE_PLAIN_MODELS_EXTRA name=dir@GPU): a plain copy of that model alone, on its own card, with the
      // engine build that card needs. The guest still has one address per replica; cli/plain-router.mjs listens there
      // in front of the copies and joins each session to the copy of the model it names.
      const primaryCards0 = groups.flatMap((g) => g.split(',')).map((s) => s.trim());
      const rdir = path.join(W, 'routed-models');
      fs.rmSync(rdir, { recursive: true, force: true });
      const routeTo = [];
      if (routed.length) {
        fs.mkdirSync(rdir);
        // the engine builds to choose from: those beside the main runtime, and ENCLAVE_PLAIN_ROUTED_RUNTIMES="dir[;dir]"
        // (a build for a card the main runtime has no code for, e.g. /vm/nn2code/nnrt-gpu-ampere for an RTX 3070 Ti)
        const named = String(process.env.ENCLAVE_PLAIN_ROUTED_RUNTIMES || '').split(';').map((x) => x.trim()).filter(Boolean).map((d) => path.resolve(d));
        for (const d of named) if (!fs.existsSync(path.join(d, 'path.json'))) throw new Error(`ENCLAVE_PLAIN_ROUTED_RUNTIMES ${d}: no path.json (not an engine build)`);
        const devices = detectDevices(), paths = [...named.flatMap((d) => readPaths(path.dirname(d)).filter((p) => p.dir === d)), ...readPaths(path.dirname(rt))];
        for (const [k, x] of routed.entries()) {
          const dev = devices.find((d) => d.uuid === x.gpu);
          if (!dev) throw new Error(`ENCLAVE_PLAIN_MODELS_EXTRA ${x.name}@${x.gpu}: no such card on this host (nvidia-smi -L)`);
          if (primaryCards0.includes(x.gpu) || x.gpu === shield.gpu) throw new Error(`ENCLAVE_PLAIN_MODELS_EXTRA ${x.name}@${x.gpu}: that card already serves the main model or Shield`);
          const c = choosePath(dev, paths);
          if (!c.path) throw new Error(`ENCLAVE_PLAIN_MODELS_EXTRA ${x.name}: ${c.why}`);
          const p = c.path, port = pl.port + 40 + k, unitName = `enclave-run-${name}-plain-${x.name}`, rlog = path.join(W, `plain-engine-${x.name}.log`);
          if (new RegExp(`:${port}\\b`).test(tcp)) throw new Error(`TCP port ${port} is already in use on this host (the plain copy of ${x.name})`);
          fs.symlinkSync(x.dir, path.join(rdir, x.name));
          const penv = fs.existsSync(path.join(p.dir, 'engine.env'))
            ? fs.readFileSync(path.join(p.dir, 'engine.env'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l)) : [];
          // the main copy's settings, less what a small card cannot give (MemoryLow=16G, the 35B's draft model).
          // No MTP drafting (ENCLAVE_GGML_LOAD_MTP=0, as the overflow copies): with no recurrent-state rollback slots
          // (ENCLAVE_GGML_N_RS_SEQ unset) a hybrid model's 2-token verify aborted the copy, GGML_ASSERT(rs_z >= 0) in
          // llama-memory-recurrent.cpp, on its first drafted turn (run35, 2026-12-20). Nothing follows this card the way
          // the Shield card's copy is followed, so systemd starts it again after a crash.
          const args = ['systemd-run', '--user', `--unit=${unitName}`, '--collect', '-q', '-p', 'MemoryMax=8G', '-p', 'MemorySwapMax=0', '-p', 'CPUWeight=500',
            '-p', 'Restart=on-failure', '-p', 'RestartSec=5',
            '-p', `StandardOutput=file:${rlog}`, '-p', `StandardError=file:${rlog}`, '-E', `CUDA_VISIBLE_DEVICES=${dev.uuid}`, ...plainExtraEnv(),
            '-E', `LD_LIBRARY_PATH=${p.dir}:${path.join(p.dir, 'cuda')}`, '-E', `ENCLAVE_GGML_BACKEND_DIR=${path.join(p.dir, 'backends')}`, '-E', 'ENCLAVE_GGML_N_GPU_LAYERS=-1',
            '-E', 'ENCLAVE_GGML_N_THREADS=4', '-E', 'ENCLAVE_GGML_N_THREADS_BATCH=8',
            '-E', `ENCLAVE_GGML_N_CTX=${ctx}`, '-E', `ENCLAVE_GGML_MAX_SESSIONS=${sessions}`, '-E', `ENCLAVE_GGML_PARK_SLOTS=${parks}`, '-E', 'ENCLAVE_GGML_POOLED=1', '-E', 'ENCLAVE_GGML_LAZY_MODE=off', '-E', 'ENCLAVE_GGML_LOAD_MODE=none',
            '-E', 'ENCLAVE_GGML_LOAD_MTP=0', '-E', `ENCLAVE_NN_SERVE=127.0.0.1:${port}`, ...penv.flatMap((e) => ['-E', e]),
            path.join(p.dir, 'wasmtime'), 'run', '-S', 'nn', '-S', `nn-graph=ggml::${path.join(rdir, x.name)}`, path.join(W, 'plain-idle.wat')];
          plains.push({ unit: unitName, args, log: rlog, gpu: dev.uuid, port, tier: 'routed', path: p.id, model: x.name });
          routeTo.push(['--route', `${x.name}=127.0.0.1:${port}`]);
          log(`plain copy of ${x.name}: ${dev.name} (${dev.uuid}) on ${p.id}, loopback port ${port}`);
        }
      }
      plainUnit = plains[0].unit; plainArgs = plains[0].args; plainLog = plains[0].log;
      // OVERFLOW (--shield-plain-overflow UUID[;UUID…] | auto): copies of the model on cards too small to hold it, each
      // with the engine build its hardware needs (cli/engine-paths.mjs). Attention, the shared layers and the KV cache
      // are on the card; the experts stay in the mapped model file on the CPU side (ENCLAVE_GGML_N_CPU_MOE), the hot
      // ones in a cache on the card (ENCLAVE_GGML_MOE_CACHE_MIB), misses read with direct I/O. A soft memory cap
      // (MemoryHigh) instead of MemoryLow: what does not fit is dropped and read again, never pushing the primary
      // copies or the guest into swap. Low CPU weight: the primary copies keep the cores. The guest opens a session
      // here only while every primary copy is at its cap (wasmtime-nn-remote.patch, ENCLAVE_NN_PLAIN_OVERFLOW_ADDR).
      if (pl.overflow) {
        const ov = pl.overflow;
        const devices = detectDevices();
        const paths = [...(ov.runtime ? readPaths(path.dirname(path.resolve(ov.runtime))).filter((p) => p.dir === path.resolve(ov.runtime)) : []),
          ...readPaths(path.dirname(rt))];
        const osrc = ov.dir ? path.resolve(ov.dir) : src;
        if (!hasGguf(osrc)) throw new Error(`--shield-plain-overflow-dir: no .gguf in ${osrc}`);
        const primaryCards = groups.flatMap((g) => g.split(',')).map((s) => s.trim());
        let targets;
        if (ov.gpu === 'auto') {
          const plan = planTiers({ devices, paths, modelBytes: modelBytes(osrc), kvBytes: 2 * 1024 ** 3, exclude: [shield.gpu, ...primaryCards].filter(Boolean) });
          for (const why of plan.skipped) log(`overflow: ${why}`);
          targets = plan.overflow;
        } else {
          targets = String(ov.gpu).split(';').map((s) => s.trim()).filter(Boolean).map((uuid) => {
            const dev = devices.find((d) => d.uuid === uuid);
            if (!dev) throw new Error(`--shield-plain-overflow ${uuid}: no such card on this host (nvidia-smi -L)`);
            if (primaryCards.includes(uuid) || uuid === shield.gpu) throw new Error(`--shield-plain-overflow ${uuid}: that card already serves another tier`);
            const c = choosePath(dev, paths);
            if (!c.path) throw new Error(`--shield-plain-overflow: ${c.why}`);
            return { dev, path: c.path };
          });
        }
        const omdir = path.join(W, 'overflow-models'), olink = path.join(omdir, volumes[0].name);
        fs.rmSync(omdir, { recursive: true, force: true }); fs.mkdirSync(omdir); fs.symlinkSync(osrc, olink);
        for (const x of extra) fs.symlinkSync(x.dir, path.join(omdir, x.name));
        for (const [j, { dev, path: p }] of targets.entries()) {
          const port = ov.port + j, unitName = `enclave-run-${name}-overflow${j + 1}`, olog = path.join(W, `overflow-engine-${j + 1}.log`);
          if (new RegExp(`:${port}\\b`).test(tcp)) throw new Error(`TCP port ${port} is already in use on this host: choose another --shield-plain-overflow-port`);
          const oenv = fs.existsSync(path.join(p.dir, 'engine.env'))
            ? fs.readFileSync(path.join(p.dir, 'engine.env'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l)) : [];
          // the card's free memory after the dense weights and the KV pool goes to the expert cache, unless given
          const cacheMib = ov.cacheMib || Math.max(512, Math.floor(dev.memMiB * 0.92 - 4096));
          const args = ['systemd-run', '--user', `--unit=${unitName}`, '--collect', '-q', '-p', `MemoryHigh=${ov.memGb}G`, '-p', `MemoryMax=${ov.memGb + 4}G`,
            '-p', 'MemorySwapMax=0', '-p', 'CPUWeight=50', '-p', 'Nice=5',
            '-p', `StandardOutput=file:${olog}`, '-p', `StandardError=file:${olog}`, '-E', `CUDA_VISIBLE_DEVICES=${dev.uuid}`, ...plainExtraEnv(),
            '-E', `LD_LIBRARY_PATH=${p.dir}:${path.join(p.dir, 'cuda')}`, '-E', `ENCLAVE_GGML_BACKEND_DIR=${path.join(p.dir, 'backends')}`, '-E', 'ENCLAVE_GGML_N_GPU_LAYERS=-1',
            '-E', 'ENCLAVE_GGML_N_CPU_MOE=all', '-E', `ENCLAVE_GGML_MOE_CACHE_MIB=${cacheMib}`, '-E', 'ENCLAVE_GGML_EXTRA_BUFTS=0',
            // no MTP head: each session's MTP context wants ~520 MB of compute buffers on the card, and beside the
            // expert cache the second one failed on an 8 GB card ("mtp_unavailable", 2026-12-18); without the head a
            // drafting turn decodes plainly (ell_mtp_available() = 0), and the card's memory goes to the experts
            '-E', 'ENCLAVE_GGML_LOAD_MTP=0',
            '-E', 'ENCLAVE_GGML_LOAD_MODE=mmap', '-E', 'ENCLAVE_GGML_LAZY_MODE=auto',
            '-E', `ENCLAVE_GGML_N_THREADS=${ov.threads}`, '-E', `ENCLAVE_GGML_N_THREADS_BATCH=${ov.threads}`,
            '-E', `ENCLAVE_GGML_N_CTX=${Math.max(8192, ov.sessions * 4096)}`, '-E', `ENCLAVE_GGML_MAX_SESSIONS=${ov.sessions}`, '-E', 'ENCLAVE_GGML_PARK_SLOTS=0', '-E', 'ENCLAVE_GGML_POOLED=1',
            '-E', `ENCLAVE_NN_SERVE=127.0.0.1:${port}`, ...oenv.flatMap((e) => ['-E', e]), ...(ov.env || []).flatMap((e) => ['-E', e]),
            path.join(p.dir, 'wasmtime'), 'run', '-S', 'nn', '-S', `nn-graph=ggml::${olink}`,
            ...extra.flatMap((x) => ['-S', `nn-graph=ggml::${path.join(omdir, x.name)}`]), path.join(W, 'plain-idle.wat')];
          plains.push({ unit: unitName, args, log: olog, gpu: dev.uuid, port, tier: 'overflow', path: p.id });
          overFwd.push({ name: `enclave-plain-overflow${j + 1}`, port: 7411, target: `127.0.0.1:${port}` });
          log(`overflow ${j + 1}: ${dev.name} (${dev.uuid}) on ${p.id}, ${ov.sessions} sessions, expert cache ${cacheMib} MiB, RAM cap ${ov.memGb} GB`);
        }
        if (overFwd.length) {
          envLines.push(`ENCLAVE_NN_PLAIN_OVERFLOW_ADDR=${overFwd.map((f, j) => `127.64.0.${10 + plainFwd.length + j}:7411`).join(',')}`,
            `ENCLAVE_NN_PLAIN_OVERFLOW_SLOTS=${ov.sessions}`);
        }
      }
      if (routed.length) {
        // the router takes each forward's place: forward i reaches router port pl.port+30+i, whose default is the copy
        // that forward reached before
        const listen = [];
        for (const [i, f] of [...plainFwd, ...overFwd].entries()) {
          const rport = pl.port + 30 + i;
          if (new RegExp(`:${rport}\\b`).test(tcp)) throw new Error(`TCP port ${rport} is already in use on this host (the plain-copy router)`);
          listen.push('--listen', `127.0.0.1:${rport}=${f.target}`);
          f.target = `127.0.0.1:${rport}`;
        }
        const rlog = path.join(W, 'plain-router.log');
        plainRouter = { unit: `enclave-run-${name}-plain-router`, log: rlog,
          args: ['systemd-run', '--user', `--unit=enclave-run-${name}-plain-router`, '--collect', '-q', '-p', `StandardOutput=file:${rlog}`, '-p', `StandardError=file:${rlog}`,
            process.execPath, path.join(path.dirname(fileURLToPath(import.meta.url)), 'plain-router.mjs'), ...listen, ...routeTo.flat()] };
      }
      forwards = [...plainFwd, ...overFwd, ...forwards];
      // the guest's own masked engine takes the same session count (dominit.c reads these from the env file)
      envLines.push(`ENCLAVE_GGML_MAX_SESSIONS=${sessions}`, `ENCLAVE_GGML_N_CTX=${ctx}`, `ENCLAVE_GGML_PARK_SLOTS=${parks}`);
    }
    if (shield.experts) {
      const m = /^(\d+)\/(\d+)$/.exec(shield.experts);
      if (!m || +m[1] < 1 || +m[1] > +m[2] || +m[2] > 512) throw new Error('--shield-experts takes N/L: the first N of the model\'s L layers');
      const local = [];
      for (let l = +m[1]; l < +m[2]; l++) for (const w of ['ffn_gate_exps', 'ffn_up_exps', 'ffn_down_exps']) local.push(`blk.${l}.${w}.weight`);
      const lines = ['SHIELDED_EXPERT_OFFLOAD=1', 'SHIELDED_EXPERT_BATCH=2', 'SHIELDED_MIN_MACS_EXPERT=1000000', 'SHIELDED_FIELD_THREADS=2', 'SHIELDED_POOL_DEPTH_EXPERT=8',
        'SHIELDED_MAX_M=8',   // per-expert scratch on the card scales with this; 64 would triple each expert's footprint
        ...(local.length ? [`SHIELDED_LOCAL_SITES=${local.join(',')}`] : [])];
      envLines.push(...lines);
    }
    // ENCLAVE_SHIELD_EXTRA_ENV: extra SHIELDED_* engine settings for a local experiment ("A=1;B=2"); measured like the rest
    for (const kv of String(process.env.ENCLAVE_SHIELD_EXTRA_ENV || '').split(';').map((s) => s.trim()).filter(Boolean)) {
      if (!/^(SHIELDED_[A-Z0-9_]+|GOMP_SPINCOUNT|OMP_WAIT_POLICY|ENCLAVE_GGML_N_RS_SEQ|ENCLAVE_GGML_LOAD_MTP|ENCLAVE_GGML_EXTRA_BUFTS|GGML_CPU_LIGHT_MACS|ENCLAVE_GGML_LOAD_MODE|ENCLAVE_GGML_LAZY_MODE)=[^\n]*$/.test(kv)) throw new Error(`ENCLAVE_SHIELD_EXTRA_ENV: ${kv} is not a SHIELDED_NAME=value`);
      const k = kv.split('=')[0], at = envLines.findIndex((l) => l.startsWith(k + '='));
      if (at >= 0) envLines[at] = kv; else envLines.push(kv);
    }
    if (cachedRing) envLines.push('SHIELDED_CACHED_RING=1');
    fs.writeFileSync(path.join(W, 'shield-local-env'), envLines.join('\n') + '\n');
    buildEnv.SHIELD_LOCAL_ENV_FILE = path.join(W, 'shield-local-env');
    shieldUnit = `enclave-run-${name}-shield`;
    shieldArgs = ['systemd-run', '--user', `--unit=${shieldUnit}`, '--collect', '-q', '-p', `MemoryMax=${Math.ceil(shield.vramGb + 8)}G`, '-p', 'MemorySwapMax=0', '-p', `StandardOutput=file:${path.join(W, 'shield-worker.log')}`,
      '-p', `StandardError=file:${path.join(W, 'shield-worker.log')}`, ...(shield.gpu ? workerGpuEnv(shield.worker, shield.gpu) : []), ...shieldWorkerEnv(),
      // the worker's captured exchange graphs: one per (group, row count), cleared when full. The 35B has ~243 groups and
      // every prefill tail adds a row count, so the default 1024 thrashed (~100 us an exchange re-captured, 2026-12-18)
      '-E', 'SHIELDED_GRAPH_CACHE_ENTRIES=4096',
      // on a Linux Shield host the worker listens on TCP only, and the run's forwarder serves the vsock port the host relays
      // the guest to (startOnLinuxHost): the worker's own blocking vsock writes from the owner's system crawled at ~250 KB/s
      // (a 696 KB reply took over 3 s, no answer in 9 min), where the forwarder's carry the same replies at full speed
      path.resolve(shield.worker), '--host', '127.0.0.1', '--port', String(port), ...(lhost ? [] : ['--vsock-port', String(port)]), '--vram-gb', String(shield.vramGb),
      ...(lhost ? [] : ['--shm', shieldRing(name)]), ...(cachedRing ? ['--guest-ram', guestRam(name)] : [])];
    // one 64 MiB masked-data ring shared by the worker and the guest (an ivshmem device, see run-domain.sh)
    fs.rmSync(shieldRing(name), { force: true }); fs.writeFileSync(shieldRing(name), '', { mode: 0o600 }); fs.truncateSync(shieldRing(name), 64 << 20);
  }
  // --plain-gpu (no Shield): every session of the model on plain engine copies on this machine's cards (unmasked: this
  // machine sees the tokens; the app and its config run in the guest). Measured into the image as /rt/plain-local.
  if (plain) {
    if (volumes.length < 1) throw new Error('--plain-gpu serves a model: give its --volume first');
    const pc = plainOnly({ root, W, name, plain, volumes, log });
    plains.push(...pc.plains);
    forwards = [...pc.forwards, ...forwards];
    fs.writeFileSync(path.join(W, 'plain-local'), pc.envLines.join('\n') + '\n');
    buildEnv.PLAIN_LOCAL_ENV_FILE = path.join(W, 'plain-local');
    buildEnv.ISOLATION_LOCAL_RUN = '1';
  }
  if (be.backend === 'linux-host') buildEnv.ENCLAVE_LAUNCH = 'linux-host';
  // --forward NAME:PORT=HOST:PORT: a measured list of TCP destinations (m2/localbridge in the guest, local-forward here)
  let routeArgs = null;
  if (forwards.length) {
    cfg = cfg || {};
    const busy = sh(root, ['ss', '-lH', '--vsock']).stdout || '';
    let vs = 19460;
    const lines = [], args = [];
    forwards.forEach((f, i) => {
      while (new RegExp(`:${vs}\\b`).test(busy)) vs++;
      lines.push(`${f.name} 127.64.0.${10 + i} ${f.port} ${vs}`); args.push('-route', `${vs}=${f.target}`); vs++;
    });
    fs.writeFileSync(path.join(W, 'local-routes'), lines.join('\n') + '\n');
    buildEnv.LOCAL_ROUTES_FILE = path.join(W, 'local-routes');
    routeArgs = args;
  }
  let configFile = null;
  if (cfg) {
    configFile = path.join(W, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify(cfg), { mode: 0o600 });
    buildEnv.ISOLATION_LOCAL_RUN = '1';   // the front that hands a no-deployment guest its bundle's config
  }
  // A model is preloaded only when the RAM the guest SEES, less 256 MiB, covers its weights (modelvol.h), and the
  // guest sees about 5% less than it is given (measured: 2048 -> 1823 MiB, 35584 -> 33833 MiB); the image and the
  // runtime sit in RAM too. Short of that the volume is mounted but the engine has no graph, and the first request
  // fails. So: 7% over the volume's bytes plus 1 GiB, rounded up to 256 MiB.
  const need = modelBytes ? Math.ceil((modelBytes * 1.07 + 1024 * 2 ** 20) / (256 * 2 ** 20)) * 256 : 512;
  // with experts offloaded the engine also keeps an encoded copy of every expert it placed, to mint their pads from
  const expertMiB = shield?.experts ? Math.ceil(modelBytes * 0.9 * (+shield.experts.split('/')[0] / +shield.experts.split('/')[1]) / 2 ** 20) : 0;
  const needAll = need + (shield ? 6144 : 0) + expertMiB;   // + the engine's encoded copy of the offloaded weights and its pad rings
  if (mem == null) mem = needAll;
  else if (modelBytes && mem < needAll) throw new Error(`--mem ${mem} is too small for this model${shield ? ' with Shield' : ''}: give at least ${needAll}`);
  else if (false) throw new Error(`--mem ${mem} is too small for ${(modelBytes / 2 ** 30).toFixed(1)} GiB of model: give at least ${need}`);
  const bundle = toBundle({ root, tools, input, W, name, mem, vcpus, configFile, log });
  const appId = must(root, [tools.bundle, 'id', bundle], 'reading the AppID').trim();
  log('building the measured guest image');
  const img = path.join(W, 'app.cpio.gz');
  const built = must(root, ['sh', 'isolation/m4/build-app-guest.sh', bundle, img, String(vcpus)], 'building the guest image', { env: buildEnv });
  if (volLines) fs.writeFileSync(`${img}.volumes`, volLines);
  if (shield && !lhost) fs.writeFileSync(`${img}.shield-ring`, shieldRing(name) + '\n');
  // the cached ring (dominit.c shield_cring_setup): guest RAM on a private /dev/shm file the worker maps the shared
  // ring pages from. Created empty and 0600 here; QEMU sizes it. Removed again when the guest stops.
  if (shield && cachedRing) {
    const gram = guestRam(name);
    fs.rmSync(gram, { force: true }); fs.writeFileSync(gram, '', { mode: 0o600 });
    fs.writeFileSync(`${img}.shield-guest-ram`, gram + '\n');
  }
  if (shield?.bankGb > 0) {
    // the pad bank: a sparse scratch file next to the guest's state (put the state directory on fast storage)
    const bank = path.join(shield.bankDir || W, `${name}.padbank`);
    fs.rmSync(bank, { force: true }); fs.writeFileSync(bank, ''); fs.truncateSync(bank, shield.bankGb * 2 ** 30);
    fs.writeFileSync(`${img}.shield-bank`, bank + '\n');
  }
  let measurement = /^predicted measurement: ([0-9a-f]{96})$/m.exec(built)?.[1], lhBoot = null;
  if (be.backend === 'linux-host') {
    const kernel = /^linux-host kernel: (.+)$/m.exec(built)?.[1], cmdline = /^linux-host cmdline: (.+)$/m.exec(built)?.[1];
    if (!kernel || !cmdline) throw new Error(`the image build printed no Linux host launch:\n${built}`);
    const LH = await import('./linuxhost-local.mjs');
    lhBoot = { kernel: fs.readFileSync(kernel), initrd: fs.readFileSync(img), cmdline };
    measurement = await LH.launchDigest(lhBoot.kernel, lhBoot.initrd, cmdline);
  }
  if (!measurement) throw new Error(`the image build printed no measurement:\n${built}`);
  const tag = `er-${name}`;
  if (shieldArgs) {
    spawnSync('systemctl', ['--user', 'stop', shieldUnit]);
    log(`starting the Shield worker (${shield.gpu || 'default GPU'}, ${shield.vramGb} GB, vsock port ${shield.port})`);
    must(root, shieldArgs, 'starting the Shield worker');
    await sleep(1500);
    if (!unitActive(shieldUnit)) throw new Error(`the Shield worker did not stay up:\n${(() => { try { return fs.readFileSync(path.join(W, 'shield-worker.log'), 'utf8').trim().split('\n').slice(-8).join('\n'); } catch { return ''; } })()}`);
  }
  for (const p of plains) {
    spawnSync('systemctl', ['--user', 'stop', p.unit]);
    log(p.tier === 'overflow'
      ? `starting an overflow copy for Shield off (${p.gpu}, ${p.path}, experts on CPU + NVMe, loopback port ${p.port})`
      : p.tier === 'routed' ? `starting the plain copy of ${p.model} for Shield off (${p.gpu}, ${p.path}, unmasked, loopback port ${p.port})`
      : `starting the plain engine for Shield off (${p.gpu}, unmasked, loopback port ${p.port})`);
    must(root, p.args, 'starting the plain engine');
  }
  if (plainRouter) {
    spawnSync('systemctl', ['--user', 'stop', plainRouter.unit]);
    fs.rmSync(plainRouter.log, { force: true });
    must(root, plainRouter.args, 'starting the plain-copy router');
    if (!await waitFor(plainRouter.log, /plain-router: listening/, 10000, () => unitActive(plainRouter.unit)))
      throw new Error(`the plain-copy router did not start:\n${(() => { try { return fs.readFileSync(plainRouter.log, 'utf8').trim(); } catch { return ''; } })()}`);
  }
  if (be.backend === 'linux-host')
    return await startOnLinuxHost({ root, W, name, tag, tools, img, volLines, routeArgs, forwards, plains, lhBoot, mem, vcpus, appId, measurement, input, volumes, cfg, hostImages,
      shield: shield ? { port: shield.port, unit: shieldUnit, gpu: shield.gpu || null, vramGb: shield.vramGb, plain: shield.plain ? { gpu: shield.plain.gpu } : null } : null, log });
  log(`starting the ${be.backend.toUpperCase()} guest (${vcpus} vCPU, ${mem} MiB)`);
  const host = must(root, ['sh', 'isolation/m2/run-domain.sh', 'start', img, 'snp', tag, W, String(vcpus), String(mem), String(100 * vcpus)], 'starting the guest');
  fs.writeFileSync(path.join(W, `${tag}.host`), host);
  const unit = / unit=(\S+)/.exec(host)?.[1], cid = Number(/ cid=(\d+)/.exec(host)?.[1]);
  if (!unit || !cid) throw new Error(`the launcher printed no unit/cid:\n${host}`);
  const meta = { name, backend: be.backend, tag, unit, cid, appId, measurement, mem, vcpus, input: path.resolve(input), repo: root, startedAt: new Date().toISOString(),
    volumes: volumes.map((v) => v.name), config: !!cfg, shieldUnit, shieldPort: shield ? shield.port : null,
    // which cards, for the attestation dialog's GPU section (enclave local connect)
    shield: shield ? { gpu: shield.gpu || null, vramGb: shield.vramGb, plain: shield.plain ? { gpu: shield.plain.gpu } : null } : null,
    padBank: shield?.bankGb > 0 ? path.join(shield.bankDir || W, `${name}.padbank`) : null };
  fs.writeFileSync(path.join(W, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  const serial = path.join(W, `${tag}.serial`);
  if (!await waitFor(serial, /DOM serving vsock=443/, volumes.length ? 900000 : 90000, () => unitActive(unit))) {
    const tail = (() => { try { return fs.readFileSync(serial, 'latin1').trim().split('\n').slice(-15).join('\n'); } catch { return '(no console output)'; } })();
    // a guest QEMU refused never writes its console: its reason is on the unit's stderr, in the journal
    const qemu = spawnSync('journalctl', ['--user', '-u', unit, '-n', '12', '--no-pager', '-o', 'cat'], { encoding: 'utf8' }).stdout?.trim();
    stop(name);
    throw new Error(`the guest did not come up:\n${tail || '(no console output)'}${qemu ? `\n--- ${unit}:\n${qemu}` : ''}`);
  }
  if (volumes.length) {
    const short = /DOM model volume (\S+): [^\n]*mounted only/.exec(fs.readFileSync(serial, 'latin1'));
    if (short) { stop(name); throw new Error(`the guest mounted ${short[1].replace(/:$/, '')} but did not load it (too little memory): ${short[0].replace(/^DOM /, '')}. Give more --mem`); }
  }
  if (shield && !/DOM Shield \(local run\)/.test(fs.readFileSync(serial, 'latin1'))) { stop(name); throw new Error('the guest came up without Shield: see `enclave local logs ' + name + '`'); }
  for (const p of [...plains]) {
    // each copy loaded beside the guest; the switch is only offered once they serve
    if (!await waitFor(p.log, /wasi-nn: serving /, 600000, () => unitActive(p.unit))) {
      const tail = (() => { try { return fs.readFileSync(p.log, 'utf8').trim().split('\n').slice(-8).join('\n'); } catch { return ''; } })();
      if (p.tier === 'overflow') {
        // spare capacity, not a promise: the guest passes over a copy that does not answer, so the run goes on
        spawnSync('systemctl', ['--user', 'stop', p.unit]);
        plains.splice(plains.indexOf(p), 1);
        log(`overflow copy on ${p.gpu} did not come up; running without it:\n${tail}`);
        continue;
      }
      stop(name);
      throw new Error(`the plain engine on ${p.gpu} did not come up:\n${tail}`);
    }
  }
  if (plains.length) {
    meta.plainUnit = plains[0].unit; meta.plainUnits = [...plains.map((p) => p.unit), ...(plainRouter ? [plainRouter.unit] : [])]; meta.plainGpu = shield?.plain?.gpu ?? plain?.gpu;
    if (plainRouter) meta.plainRouter = { unit: plainRouter.unit, args: plainRouter.args, log: plainRouter.log };
    // how to start each copy again: a copy on the Shield worker's card is stopped while Shield is on and started
    // again when it goes off (enclave local connect follows the switch, attach({ follow: true }))
    meta.plainLaunch = plains.map((p) => ({ unit: p.unit, gpu: p.gpu, args: p.args, log: p.log }));
  }
  let routeUnit = null;
  if (routeArgs) {
    routeUnit = `enclave-run-${name}-routes`;
    spawnSync('systemctl', ['--user', 'stop', routeUnit]);
    must(root, ['systemd-run', '--user', `--unit=${routeUnit}`, '--collect', '-q', '-p', `BindsTo=${unit}.service`, '-p', `StandardOutput=file:${path.join(W, 'routes.log')}`,
      '-p', `StandardError=file:${path.join(W, 'routes.log')}`, tools.forward, '-cid', String(cid), ...routeArgs], 'starting the route forwarder');
    meta.routeUnit = routeUnit; meta.routes = forwards.map((f) => `${f.name}:${f.port} -> ${f.target}`);
  }
  const fwdUnit = `enclave-run-${name}-fwd`, fwdLog = path.join(W, 'fwd.log');
  spawnSync('systemctl', ['--user', 'stop', fwdUnit]);
  must(root, ['systemd-run', '--user', `--unit=${fwdUnit}`, '--collect', '-q', '-p', `BindsTo=${unit}.service`, '-p', `StandardOutput=file:${fwdLog}`, '-p', `StandardError=file:${fwdLog}`,
    tools.fwd, '-cid', String(cid)], 'starting the forwarder');
  const m = await waitFor(fwdLog, /FWD listening 127\.0\.0\.1:(\d+)/, 10000);
  if (!m) { stop(name); throw new Error('the forwarder did not start'); }
  Object.assign(meta, { fwdUnit, port: Number(m[1]), origin: `https://127.0.0.1:${m[1]}` });
  fs.writeFileSync(path.join(W, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  return meta;
}

// THE V100 FOLLOWS THE SWITCH. A plain-engine copy on the Shield worker's card cannot share it with Shield's masked
// experts (about 28 GB of the 32): while Shield is on the copy is stopped, so the worker can reserve them; while it is
// off the copy runs and takes its share of the sessions. The proxy sees every switch made through it: turning Shield on
// waits for the copy to exit before the guest hears of it, turning it off starts the copy after the guest has. A poll
// every few seconds catches the rest (a guest that just started, with Shield on; a switch made from elsewhere).
// PLACEMENT. A confidential guest's vCPUs that the host scheduler stacks on two SMT siblings of one core slow every
// barrier of its CPU work: the same boot ran 4 tok/s floating and 12 pinned (2026-12-18). vCPU i goes on the first
// thread of physical core i, the VM's other threads and the Shield worker on the last second thread (spread over all
// of them it slowed the vCPUs it shared cores with: 16 tok/s against 20-22). Applied only where it
// differs (cheap to repeat), and only when the host has a core for every vCPU.
function pinGuest(name, log = () => {}) {
  try {
    const m = readMeta(name); if (!m?.unit) return;
    const pid = Number(spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', m.unit], { encoding: 'utf8' }).stdout);
    if (!pid) return;
    const cores = new Map();   // core id -> [threads]
    for (const d of fs.readdirSync('/sys/devices/system/cpu')) {
      if (!/^cpu\d+$/.test(d)) continue;
      try {
        const id = fs.readFileSync(`/sys/devices/system/cpu/${d}/topology/core_id`, 'utf8').trim() + '/' + fs.readFileSync(`/sys/devices/system/cpu/${d}/topology/physical_package_id`, 'utf8').trim();
        (cores.get(id) || cores.set(id, []).get(id)).push(Number(d.slice(3)));
      } catch {}
    }
    const list = [...cores.values()].map((t) => t.sort((a, b) => a - b)).sort((a, b) => a[0] - b[0]);
    const tasks = fs.readdirSync(`/proc/${pid}/task`).map((t) => ({ tid: t, comm: (() => { try { return fs.readFileSync(`/proc/${pid}/task/${t}/comm`, 'utf8').trim(); } catch { return ''; } })() }));
    const vcpus = tasks.filter((t) => /^CPU \d+\/KVM$/.test(t.comm));
    if (!vcpus.length || vcpus.length > list.length || list.some((t) => t.length < 2)) return;
    const seconds = list.map((t) => t[1]);
    const want = (tid, cpus) => {
      let cur = ''; try { cur = /Cpus_allowed_list:\s*(\S+)/.exec(fs.readFileSync(`/proc/${pid}/task/${tid}/status`, 'utf8'))?.[1] || ''; } catch { return; }
      if (cur !== cpus) spawnSync('taskset', ['-pc', cpus, tid]);
    };
    for (const v of vcpus) want(v.tid, String(list[Number(/^CPU (\d+)/.exec(v.comm)[1])][0]));
    // the kernel's own list form (ranges), so an unchanged placement compares equal and is left alone
    const ranges = (a) => a.slice().sort((x, y) => x - y).reduce((o, c) => { const l = o.at(-1); if (l && c === l[1] + 1) l[1] = c; else o.push([c, c]); return o; }, [])
      .map(([x, y]) => x === y ? `${x}` : `${x}-${y}`).join(',');
    const rest = ranges(seconds.slice(0, -1));
    for (const t of tasks) if (!vcpus.includes(t)) want(t.tid, rest);
    if (m.shieldUnit) {
      const w = Number(spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', m.shieldUnit], { encoding: 'utf8' }).stdout);
      if (w) for (const t of fs.readdirSync(`/proc/${w}/task`)) {
        let cur = ''; try { cur = /Cpus_allowed_list:\s*(\S+)/.exec(fs.readFileSync(`/proc/${w}/task/${t}/status`, 'utf8'))?.[1] || ''; } catch { continue; }
        if (cur !== String(seconds.at(-1))) spawnSync('taskset', ['-pc', String(seconds.at(-1)), t]);
      }
    }
  } catch (e) { log(`placement: ${e.message}`); }
}

function followShield(name, c, log) {
  const SHIELD = '/.well-known/enclave-shield';
  const cardsOf = (x) => String(x || '').split(/[,;]/).map((u) => u.trim()).filter(Boolean);
  const shared = () => {
    const m = readMeta(name); if (!m) return [];
    const sg = new Set(cardsOf(m.shield?.gpu));
    return (m.plainLaunch || []).filter((p) => cardsOf(p.gpu).some((g) => sg.has(g)));
  };
  let busy = Promise.resolve();
  const serial = (f) => (busy = busy.then(f, f));
  const doStop = async () => {
    let stopped = 0;
    for (const p of shared()) {
      if (!unitActive(p.unit)) continue;
      log(`Shield on: stopping the plain engine on ${p.gpu} so the Shield worker can use the card`);
      spawnSync('systemctl', ['--user', 'stop', p.unit]);
      for (let i = 0; i < 60 && unitActive(p.unit); i++) await sleep(500);
      await sleep(1500);   // the driver hands the card's memory back after the process is gone
      stopped++;
    }
    // A worker that ran beside the copy set itself up on a card the copy was filling: its exchanges then took 110-130 us
    // instead of 31 until it was restarted (2026-12-18, at every boot with Shield on). Start it again on the free card;
    // the guest's masked engine reconnects on its next graph with its whole registry, and its pad bank is kept.
    const m = readMeta(name);
    if (stopped && m?.shieldUnit && unitActive(m.shieldUnit)) {
      log('Shield on: restarting the Shield worker on the card the plain engine left');
      spawnSync('systemctl', ['--user', 'restart', m.shieldUnit]);
    }
    pinGuest(name, log);
  };
  const stopCopies = () => serial(doStop);
  // the Shield worker keeps the experts it was given (about 28 GB) until the guest's link to it closes, and with Shield off
  // the guest keeps that link open: restart the worker to hand the card back. The guest's masked engine reconnects on
  // its next graph (ggml-shielded: a lost link is retried from 1 s, and reconnects with its whole registry), so turning
  // Shield on again re-uploads them; until then its products run in the guest.
  const workerHolds = (gpu) => {
    const r = spawnSync('nvidia-smi', ['--query-compute-apps=pid,gpu_uuid,used_memory', '--format=csv,noheader,nounits'], { encoding: 'utf8' });
    const m = readMeta(name), main = m?.shieldUnit ? Number(spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', m.shieldUnit], { encoding: 'utf8' }).stdout) : 0;
    return (r.stdout || '').split('\n').some((l) => { const [pid, u, mb] = l.split(/\s*,\s*/); return main && Number(pid) === main && cardsOf(gpu).includes(u) && Number(mb) > 1024; });
  };
  const doStart = async () => {
    for (const p of shared()) {
      if (unitActive(p.unit)) continue;
      const m = readMeta(name);
      if (m?.shieldUnit && workerHolds(p.gpu)) {
        log(`Shield off: restarting the Shield worker to free ${p.gpu} (its masked experts are uploaded again when Shield goes back on)`);
        spawnSync('systemctl', ['--user', 'restart', m.shieldUnit]);
        for (let i = 0; i < 40 && workerHolds(p.gpu); i++) await sleep(500);
        await sleep(1500);
      }
      log(`Shield off: starting the plain engine on ${p.gpu} again (it serves once loaded; until then the other cards take the sessions)`);
      try { fs.writeFileSync(p.log, ''); } catch {}
      const r = spawnSync(p.args[0], p.args.slice(1), { encoding: 'utf8' });
      if (r.status !== 0) log(`could not start ${p.unit}: ${(r.stderr || '').trim()}`);
    }
  };
  const startCopies = () => serial(doStart);
  const wanted = (body) => { try { const j = JSON.parse(body.toString('utf8') || '{}'); return typeof j.on === 'boolean' ? j.on : null; } catch { return null; } };
  // a switch in flight makes every poll answer read before it stale: each switch bumps gen, a poll acts only if gen
  // did not move while it asked, and a start asks the guest once more right before launching anything
  let gen = 0, inFlight = 0;
  const state = async () => {
    const r = await fetch(c.url.replace(/\/$/, '') + SHIELD, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    return j.available ? !!j.on : null;
  };
  c.setIntercept((req) => req.method === 'POST' && req.url.split('?')[0] === SHIELD ? {
    before: async (body) => { gen++; inFlight++; if (wanted(body) === true) await stopCopies(); },
    after: async (body, status) => {
      try { if (status === 200 && wanted(body) === false) await startCopies(); } finally { gen++; inFlight--; }
    },
  } : null);
  const poll = async () => {
    pinGuest(name, log);
    if (inFlight) return;
    try {
      const g = gen, on = await state();
      if (on === null || g !== gen || inFlight) return;
      if (on) await stopCopies();
      else await serial(async () => { if (g === gen && !inFlight && (await state()) === false) await doStart(); });
    } catch {}
  };
  poll();
  setInterval(poll, 5000).unref();
}

// Verify a running guest and serve it on a pinned loopback URL. Resolves with the connect handle (url, stop()).
export async function attach({ name, listen = { host: '127.0.0.1', port: 0 }, log = () => {}, follow = false }) {
  const meta = readMeta(name);
  if (!meta) throw new Error(`no local guest named "${name}": enclave local ps`);
  if (!unitActive(meta.unit)) throw new Error(`"${name}" is not running`);
  if (meta.backend === 'linux-host') return attachOnLinuxHost({ meta, listen, log });
  const root = meta.repo, W = path.join(stateRoot(), name);
  const C = await import('./connect.mjs');
  // what a guest of this name must be: the measurement and AppID this machine built for it (meta.json, written by
  // `enclave run`), on this machine's AMD collateral
  const expect = async (m) => {
    const col = await collateral({ root, origin: m.origin, measurement: m.measurement, appId: m.appId, W, log });
    const verify = C.composeVerifier({ snp: await C.guestVerifier({ unbound: true, measurements: [m.measurement], appSha: m.appId,
      minTcb: col.minTcb, vcek: col.vcek, amdChain: col.amdChain, kds: false }), shield: null });
    return { col, verify };
  };
  const first = await expect(meta);
  // `enclave run` again under this name (a new config or app) starts a new guest on another port: follow it, held to
  // what this machine built for the new one, instead of serving a dead origin until someone reconnects by hand
  let at = meta;
  const relocate = async () => {
    const m = readMeta(name);
    // a guest still starting has a record without its port yet
    if (!m || !Number.isInteger(m.port) || !m.measurement || !unitActive(m.unit) || (m.port === at.port && m.measurement === at.measurement && m.unit === at.unit)) return null;
    const { verify } = await expect(m);
    // followed only once the proxy has attested it (moved); until then every request that finds the old guest gone asks again
    return { port: m.port, verify, moved: () => {
      if (m.measurement !== at.measurement) log(`${name} was started again: measurement ${at.measurement.slice(0, 16)}… -> ${m.measurement.slice(0, 16)}…, app ${m.appId.slice(0, 12)}…`);
      at = m;
    } };
  };
  // what the verdict was held to, for the app's attestation dialog (CONNECT_PATH)
  // every card each mode runs on: --shield-gpu and --shield-plain-gpu are CUDA_VISIBLE_DEVICES lists (A,B splits the model)
  const cardsOf = (list) => String(list || '').split(/[,;]/).map((u) => u.trim()).filter(Boolean);
  const gpus = { shield: cardsOf(meta.shield?.gpu).map(gpuInfo), plain: cardsOf(meta.shield?.plain?.gpu).map(gpuInfo) };
  const describe = () => ({ expected: { measurement: at.measurement, appId: at.appId, source: 'built on this machine by enclave run' },
    checks: ['AMD SEV-SNP report signed by this chip\'s VCEK, chained to AMD\'s root', 'fresh: bound to this proxy\'s nonce',
      'measurement and AppID are the expected ones', 'the TLS key this proxy pins is the one the report binds'],
    product: first.col.product, deployment: null,
    // the bytes a page needs to verify the same report itself: AMD's chain as the CLI carries it, this chip's VCEK, AMD's CRL
    collateral: { product: first.col.product, chainPem: first.col.amdChain[first.col.product], vcek: first.col.vcek.toString('base64'),
      crl: first.col.crl ? first.col.crl.toString('base64') : null, minTcb: first.col.minTcb, verifier: '/.well-known/enclave-connect/verifier.js' },
    gpu: { masked: gpus.shield.map((g) => ({ ...g, role: 'Shield worker: masked offload' })), maskedVramGb: meta.shield?.vramGb ?? null,
      plain: gpus.plain.map((g) => ({ ...g, role: 'plain engine for Shield off: unmasked' })) } });
  const bundle = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'verifier', 'web', 'dist', 'enclave-verifier-web.js');
  const localFiles = fs.existsSync(bundle) ? { '/.well-known/enclave-connect/verifier.js': { type: 'text/javascript; charset=utf-8', file: bundle } } : {};
  // the GPU attestation: ?role=masked|plain&nonce=<64 hex>, the card's own evidence over the page's nonce, verified here
  localFiles['/.well-known/enclave-connect/gpu'] = { handler: async (u) => {
    const role = u.searchParams.get('role') === 'plain' ? 'plain' : 'masked', nonce = u.searchParams.get('nonce') || '';
    if (!/^[0-9a-f]{64}$/.test(nonce)) throw new Error('nonce: 64 hex digits');
    // each card attests on its own (its own device key and report, all over this one nonce)
    const cards = cardsOf(role === 'plain' ? at.shield?.plain?.gpu : at.shield?.gpu);
    const out = []; for (const u of cards) out.push(await gpuAttest(u, nonce, log));
    // the fabric: the host's NVSwitches, and whether the cards' NVLinks end exactly on them (only CC cards report links)
    const sw = await switchAttest(nonce, log);
    const G = await import('./nvidia-gpu.mjs');
    const parsed = out.filter((c) => c.evidence).map((c) => G.parseReport(Buffer.from(c.evidence.report, 'hex')));
    const swParsed = sw.switches.filter((x) => x.report).map((x) => G.parseReport(Buffer.from(x.report, 'hex')));
    const topology = parsed.length ? G.verifyTopology({ gpus: parsed, switches: swParsed }) : null;
    // NVLinks straight between cards (a bridge, no switch): judged on the host driver's link map, both ends attested
    const bridges = G.verifyBridges(out.map((c) => ({ uuid: c.uuid, pci: c.pci, links: c.links, attested: c.verdict?.status === 'verified', opaque32: c.opaque32 })));
    for (const x of sw.switches) delete x.report;
    return { body: JSON.stringify({ role, cards: out, switches: sw.switches, switchReason: sw.reason, topology, bridges }) + '\n' };
  } };
  const c = await C.startConnect({ host: '127.0.0.1', port: meta.port, servername: '127.0.0.1', verify: first.verify, listen, log, relocate, describe, localFiles });
  if (follow) followShield(name, c, log);
  return { meta, connect: c, product: first.col.product, current: () => at };
}

// A Linux Shield host's guest: the host's own attach first, judged here for a fresh nonce (its TPM, the image the owner
// pinned, PCR 15's host key), then every connection's report under that host key, for the launch built here.
async function attachOnLinuxHost({ meta, listen, log }) {
  const C = await import('./connect.mjs'), LH = await import('./linuxhost-local.mjs');
  const port = await LH.OwnerPort.open();
  let host;
  try { host = await LH.verifyHost(port, { images: meta.hostImages, log }); } finally { port.close(); }
  const linuxHost = await LH.linuxHostGuestVerifier({ hostKey: host.hostKey, launch: meta.measurement, appSha: meta.appId });
  const verify = C.composeVerifier({ linuxHost });
  const cards = String(meta.plain?.gpu || '').split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  const describe = () => ({ expected: { measurement: meta.measurement, appId: meta.appId, source: 'built on this machine by enclave run' },
    checks: ['the Linux Shield host\'s TPM attach for this proxy\'s nonce: EK chained to a pinned root, credential activated, boot quote replayed',
      `the host booted the pinned image ${String(host.verdict.boot.image || '').slice(0, 16)}… and holds the host key on PCR 15`,
      'the guest\'s report is signed by that host key, for the launch digest built here, with no deployment', 'the TLS key this proxy pins is the one the report binds'],
    product: 'linux-host', deployment: null, hostExcluded: false,
    gpu: { masked: [], plain: cards.map((c) => ({ vulkanDevice: c, role: 'plain engine: unmasked, the owner\'s system sees the tokens' })) } });
  const c = await C.startConnect({ host: '127.0.0.1', port: meta.port, servername: '127.0.0.1', verify, listen, log, relocate: async () => null, describe, localFiles: {} });
  return { meta, connect: c, product: 'linux-host', current: () => meta };
}

// The Shield off switch of a --shield guest (isolation/m2/front/localrun.go). on: true|false sets it, null only reads.
// It goes over a fresh attested, key-pinned connection, like everything else said to the guest.
export async function shieldSwitch({ name, on = null, log = () => {} }) {
  const a = await attach({ name, log });
  try {
    const res = await fetch(a.connect.url.replace(/\/$/, '') + '/.well-known/enclave-shield', on === null ? {} :
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on }) });
    if (res.status === 404) throw new Error(`"${name}" was not started with --shield`);
    if (!res.ok) throw new Error(`the guest refused: ${res.status} ${(await res.text()).trim()}`);
    return { name, ...(await res.json()) };
  } finally { a.connect.stop(); }
}

// the guest's RAM backing file for a local Shield guest (the cached ring); per user, per app name
// the masked-data ring's backing file: on tmpfs, never on a disk filesystem, where writeback would write-protect
// (and fault) the pages the guest and the worker write on every exchange
function shieldRing(name) { return `/dev/shm/enclave-${process.getuid?.() ?? 0}-${name}.ring`; }
function guestRam(name) { return `/dev/shm/enclave-${process.getuid?.() ?? 0}-${name}.ram`; }

export function stop(name) {
  const meta = readMeta(name);
  if (!meta) throw new Error(`no local guest named "${name}"`);
  if (meta.backend === 'linux-host') return stopOnLinuxHost(meta);
  if (meta.fwdUnit) spawnSync('systemctl', ['--user', 'stop', meta.fwdUnit]);
  if (meta.shieldUnit) spawnSync('systemctl', ['--user', 'stop', meta.shieldUnit]);
  for (const u of meta.plainUnits || [`enclave-run-${name}-plain`]) spawnSync('systemctl', ['--user', 'stop', u]);
  if (meta.routeUnit) spawnSync('systemctl', ['--user', 'stop', meta.routeUnit]);
  if (meta.padBank) fs.rmSync(meta.padBank, { force: true });   // sealed under keys that died with the guest
  const was = unitActive(meta.unit);
  if (was) spawnSync('systemctl', ['--user', 'stop', meta.unit]);
  fs.rmSync(guestRam(name), { force: true });
  fs.rmSync(shieldRing(name), { force: true });
  return { name, stopped: was };
}

// a Linux Shield host's guest: hostd stops it (owner port); this machine stops its own halves (exports, forwarders, copies)
async function stopOnLinuxHost(meta) {
  const LH = await import('./linuxhost-local.mjs');
  let stopped = false;
  try { const port = await LH.OwnerPort.open(); try { stopped = (await port.op({ op: 'stop', name: meta.name })).stopped; } finally { port.close(); } }
  catch (e) { process.stderr.write(`could not ask the host to stop ${meta.name}: ${e.message}\n`); }
  for (const u of [...(meta.ownerUnits || []), ...(meta.plainUnits || []), ...(meta.shieldUnit ? [meta.shieldUnit] : [])]) spawnSync('systemctl', ['--user', 'stop', u]);
  return { name: meta.name, stopped };
}

export function list() {
  let names = []; try { names = fs.readdirSync(stateRoot()); } catch { /* nothing run yet */ }
  return names.map(readMeta).filter(Boolean).map((m) => ({ ...m, running: unitActive(m.unit) }));
}

export function consolePath(name) {
  const meta = readMeta(name);
  if (!meta) throw new Error(`no local guest named "${name}"`);
  return path.join(stateRoot(), name, `${meta.tag}.serial`);
}

// A guest on a Linux Shield host writes its console to hostd, not to a file here: the copy beside the run's record grows
// only while something asks hostd for the rest. Pulls what was added since the copy's end (one short hold of the owner
// port); a no-op for the other backends, whose QEMU writes the file itself.
export async function refreshConsole(name) {
  const meta = readMeta(name);
  if (!meta) throw new Error(`no local guest named "${name}"`);
  if (meta.backend !== 'linux-host') return false;
  const file = path.join(stateRoot(), name, `${meta.tag}.serial`);
  const LH = await import('./linuxhost-local.mjs');
  const port = await LH.OwnerPort.open();
  try {
    for (;;) {
      const at = fs.existsSync(file) ? fs.statSync(file).size : 0;
      const r = await port.request({ op: 'console', name, from: at });
      if (!r.payload.length) return r.header.running !== false;
      fs.appendFileSync(file, r.payload);
    }
  } finally { port.close(); }
}

export function follow(file) { return spawn('tail', ['-n', '+1', '-F', file], { stdio: 'inherit' }); }
