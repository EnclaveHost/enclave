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
// Backends. `snp` is the only one built: a Linux host with SEV-SNP enabled. Windows has the same shape in
// windows/vbslike (one Hyper-V partition per app) and is not wired to this command yet. A Linux host without SNP
// has no attestable backend an ordinary machine can run (the Linux Shield host needs its own measured boot), so
// this refuses there instead of quietly starting a plain KVM guest: PRODUCT.md, "There is no plain tier".
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const stateRoot = () => path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'enclave', 'run');
const cacheRoot = () => path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'enclave', 'run');

// Which backend can this machine run? Returns { backend } or { backend: null, why }.
export function detectBackend({ platform = process.platform, readFile = fs.readFileSync, access = fs.accessSync } = {}) {
  if (platform === 'win32')
    return { backend: null, why: 'Windows runs one Hyper-V partition per app (windows/vbslike); `enclave run` does not drive it yet' };
  if (platform !== 'linux') return { backend: null, why: `no confidential guest backend on ${platform}` };
  let snp = '';
  try { snp = String(readFile('/sys/module/kvm_amd/parameters/sev_snp', 'utf8')).trim(); } catch { /* not an AMD KVM host */ }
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

function needTools(root) {
  const missing = [];
  for (const t of ['go', 'qemu-system-x86_64', 'systemd-run']) if (sh(root, ['sh', '-c', `command -v ${t}`]).status !== 0) missing.push(t);
  if (!fs.existsSync(path.join(os.homedir(), '.local', 'bin', 'sev-snp-measure')) && sh(root, ['sh', '-c', 'command -v sev-snp-measure']).status !== 0)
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
  return { bundle: path.join(bin, 'bundle'), fwd: path.join(bin, 'fwd') };
}

// app -> a contract bundle in W. `input` is a .bundle, a .wasm component, or a cargo crate directory.
function toBundle({ root, tools, input, W, name, mem, vcpus, log }) {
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
    fs.copyFileSync(src, out);
    return out;
  }
  must(root, [tools.bundle, 'build', '-label', name, '-cpu', '100', '-mem', String(mem), '-vcpus', String(vcpus), wasm, out], 'building the app bundle');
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
  const chain = path.join(root, 'test', 'fixtures', 'amd', `${product}-cert_chain.pem`);
  if (!fs.existsSync(chain)) throw new Error(`no AMD certificate chain for ${product} in test/fixtures/amd`);
  return { product, vcek: fs.readFileSync(path.join(dir, 'vcek.der')), amdChain: { [product]: fs.readFileSync(chain, 'utf8') },
    minTcb: JSON.parse(fs.readFileSync(path.join(dir, 'min-tcb.json'), 'utf8')) };
}

// Start one app in its own guest. Returns its record once the guest is serving and the forwarder is up; nothing is
// trusted yet (attach() does that).
export async function start({ root, input, name, mem = 512, vcpus = 1, log = () => {} }) {
  if (!NAME_RE.test(name)) throw new Error('a name is 1-31 characters of a-z, 0-9 and "-", starting with a letter or digit');
  const be = detectBackend();
  if (!be.backend) throw new Error(`cannot run a confidential guest here: ${be.why}`);
  needTools(root);
  const prior = readMeta(name);
  if (prior && unitActive(prior.unit)) throw new Error(`"${name}" is already running: enclave local stop ${name}`);
  const W = path.join(stateRoot(), name);
  fs.rmSync(W, { recursive: true, force: true }); fs.mkdirSync(W, { recursive: true });
  const tools = buildTools(root, log);
  const bundle = toBundle({ root, tools, input, W, name, mem, vcpus, log });
  const appId = must(root, [tools.bundle, 'id', bundle], 'reading the AppID').trim();
  log('building the measured guest image');
  const img = path.join(W, 'app.cpio.gz');
  const built = must(root, ['sh', 'isolation/m4/build-app-guest.sh', bundle, img, String(vcpus)], 'building the guest image');
  const measurement = /^predicted measurement: ([0-9a-f]{96})$/m.exec(built)?.[1];
  if (!measurement) throw new Error(`the image build printed no measurement:\n${built}`);
  const tag = `er-${name}`;
  log(`starting the ${be.backend.toUpperCase()} guest (${vcpus} vCPU, ${mem} MiB)`);
  const host = must(root, ['sh', 'isolation/m2/run-domain.sh', 'start', img, 'snp', tag, W, String(vcpus), String(mem), '100'], 'starting the guest');
  fs.writeFileSync(path.join(W, `${tag}.host`), host);
  const unit = / unit=(\S+)/.exec(host)?.[1], cid = Number(/ cid=(\d+)/.exec(host)?.[1]);
  if (!unit || !cid) throw new Error(`the launcher printed no unit/cid:\n${host}`);
  const meta = { name, backend: be.backend, tag, unit, cid, appId, measurement, mem, vcpus, input: path.resolve(input), repo: root, startedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(W, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  const serial = path.join(W, `${tag}.serial`);
  if (!await waitFor(serial, /DOM serving vsock=443/, 90000, () => unitActive(unit))) {
    const tail = (() => { try { return fs.readFileSync(serial, 'latin1').trim().split('\n').slice(-15).join('\n'); } catch { return '(no console output)'; } })();
    stop(name);
    throw new Error(`the guest did not come up:\n${tail}`);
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

// Verify a running guest and serve it on a pinned loopback URL. Resolves with the connect handle (url, stop()).
export async function attach({ name, listen = { host: '127.0.0.1', port: 0 }, log = () => {} }) {
  const meta = readMeta(name);
  if (!meta) throw new Error(`no local guest named "${name}": enclave local ps`);
  if (!unitActive(meta.unit)) throw new Error(`"${name}" is not running`);
  const root = meta.repo, W = path.join(stateRoot(), name);
  const col = await collateral({ root, origin: meta.origin, measurement: meta.measurement, appId: meta.appId, W, log });
  const C = await import('./connect.mjs');
  const verify = C.composeVerifier({ snp: await C.guestVerifier({ unbound: true, measurements: [meta.measurement], appSha: meta.appId,
    minTcb: col.minTcb, vcek: col.vcek, amdChain: col.amdChain, kds: false }), shield: null });
  const c = await C.startConnect({ host: '127.0.0.1', port: meta.port, servername: '127.0.0.1', verify, listen, log });
  return { meta, connect: c, product: col.product };
}

export function stop(name) {
  const meta = readMeta(name);
  if (!meta) throw new Error(`no local guest named "${name}"`);
  if (meta.fwdUnit) spawnSync('systemctl', ['--user', 'stop', meta.fwdUnit]);
  const was = unitActive(meta.unit);
  if (was) spawnSync('systemctl', ['--user', 'stop', meta.unit]);
  return { name, stopped: was };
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

export function follow(file) { return spawn('tail', ['-n', '+1', '-F', file], { stdio: 'inherit' }); }
