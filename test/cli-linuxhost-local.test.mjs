// `enclave run` on a Linux Shield host (cli/linuxhost-local.mjs, cli/run-local.mjs; docs/design/linux-shield-local-run.md):
// which backend the owner's system gets, the verdict on an owner guest's report under the authenticated host key, and
// the plain engine copies with no Shield. Synthetic keys and files only; no host, TPM or card is touched.
//   run: node --test test/cli-linuxhost-local.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomBytes, createHash } from 'node:crypto';
import { detectBackend, plainOnly } from '../cli/run-local.mjs';
import { linuxHostGuestVerifier, launchDigest, LINUXHOST_GUEST_FORMAT } from '../cli/linuxhost-local.mjs';
import { composeVerifier } from '../cli/connect.mjs';
import { signLinuxHostReport, linuxHostLaunchDigest } from '../relay/linuxhost-report.mjs';
import { bind1, ABI1 } from '../isolation/contract/runtime.mjs';

const noSnp = () => 'N\n';
test('the owner\'s system on a Linux Shield host gets the linux-host backend; SNP still wins where it is on', () => {
  const owner = (p) => p === '/dev/virtio-ports/enclave.owner';
  assert.deepEqual(detectBackend({ platform: 'linux', readFile: noSnp, access: () => {}, exists: owner }), { backend: 'linux-host' });
  assert.equal(detectBackend({ platform: 'linux', readFile: noSnp, access: () => {}, exists: () => false }).backend, null);
  assert.deepEqual(detectBackend({ platform: 'linux', readFile: () => 'Y\n', access: () => {}, exists: owner }), { backend: 'snp' });
});

function host() {
  const k = generateKeyPairSync('ed25519');
  return { priv: k.privateKey, pub: k.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32) };
}
const sha = (b) => createHash('sha256').update(b).digest();
const launch = linuxHostLaunchDigest({ kernelSha256: sha('k'), initrdSha256: sha('i'), cmdlineSha256: sha('c') }).toString('hex');
const appSha = sha('the app bundle').toString('hex');
function docFor(h, { spki, nonce, deployment = Buffer.alloc(32), launchHex = launch, app = appSha, data = null }) {
  const d = data || Buffer.concat([bind1(spki, nonce), Buffer.from(app, 'hex')]);
  const rep = signLinuxHostReport({ launch: Buffer.from(launchHex, 'hex'), deployment, data: d }, h.priv, h.pub);
  return { format: LINUXHOST_GUEST_FORMAT, report: rep.toString('base64'), abi: ABI1 };
}

test('an owner guest\'s report passes under the host key, for the launch built here, bound to this connection', async () => {
  const h = host(), spki = randomBytes(44), nonce = randomBytes(32);
  const v = await linuxHostGuestVerifier({ hostKey: h.pub, launch, appSha });
  const r = await v(docFor(h, { spki, nonce }), spki, nonce);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.measurement, launch);
  // and composeVerifier routes the format to it, and refuses it when no host was verified
  assert.equal((await composeVerifier({ linuxHost: v })(docFor(h, { spki, nonce }), spki, nonce)).ok, true);
  assert.equal((await composeVerifier({})(docFor(h, { spki, nonce }), spki, nonce)).ok, false);
});

test('it is refused for another host boot, another launch, a deployment, another app or another connection', async () => {
  const h = host(), other = host(), spki = randomBytes(44), nonce = randomBytes(32);
  const v = await linuxHostGuestVerifier({ hostKey: h.pub, launch, appSha });
  const cases = {
    'another host key': [docFor(other, { spki, nonce }), spki, nonce],
    'another launch': [docFor(h, { spki, nonce, launchHex: 'ab'.repeat(32) }), spki, nonce],
    'a deployment (a lease, not a local run)': [docFor(h, { spki, nonce, deployment: Buffer.alloc(32, 1) }), spki, nonce],
    'another app': [docFor(h, { spki, nonce, app: 'cd'.repeat(32) }), spki, nonce],
    'another nonce': [docFor(h, { spki, nonce: randomBytes(32) }), spki, nonce],
    'another TLS key': [docFor(h, { spki: randomBytes(44), nonce }), spki, nonce],
    'an SNP document': [{ format: 'sev-snp-guest-domain-v1', report: 'AAAA' }, spki, nonce],
  };
  for (const [what, args] of Object.entries(cases)) assert.equal((await v(...args)).ok, false, what);
  const bad = docFor(h, { spki, nonce }); const b = Buffer.from(bad.report, 'base64'); b[100] ^= 1; bad.report = b.toString('base64');
  assert.equal((await v(bad, spki, nonce)).ok, false, 'a tampered report');
  await assert.rejects(() => linuxHostGuestVerifier({ hostKey: Buffer.alloc(31), launch, appSha }));
});

test('the launch digest is the one hostd computes', async () => {
  const k = Buffer.from('kernel'), i = Buffer.from('initrd'), c = 'console=ttyS0 rdinit=/init loglevel=3';
  assert.equal(await launchDigest(k, i, c), linuxHostLaunchDigest({ kernelSha256: sha(k), initrdSha256: sha(i), cmdlineSha256: sha(Buffer.from(c)) }).toString('hex'));
});

test('plain copies with no Shield: Vulkan device groups, one copy each, routed and measured as /rt/plain-local', () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-only-'));
  try {
    const rt = path.join(t, 'nnrt-vulkan'), model = path.join(t, 'model'), W = path.join(t, 'W');
    fs.mkdirSync(path.join(rt, 'backends'), { recursive: true }); fs.mkdirSync(model); fs.mkdirSync(W);
    fs.writeFileSync(path.join(rt, 'wasmtime'), ''); fs.writeFileSync(path.join(rt, 'backends', 'libggml-vulkan.so'), '');
    fs.writeFileSync(path.join(model, 'm-00001-of-00002.gguf'), '');
    const pc = plainOnly({ root: t, W, name: 'eyesoff-ai', plain: { gpu: '0,1,2;3,4,5', runtime: rt, dir: model, port: 29714 }, volumes: [{ name: 'qwen4-35b-a3b-gguf', dir: '/nonexistent' }] });
    assert.equal(pc.plains.length, 2);
    assert.ok(pc.plains[0].args.includes('GGML_VK_VISIBLE_DEVICES=0,1,2') && pc.plains[1].args.includes('GGML_VK_VISIBLE_DEVICES=3,4,5'));
    assert.ok(!pc.plains[0].args.some((a) => a.startsWith('CUDA_VISIBLE_DEVICES')));
    assert.ok(pc.plains[1].args.includes('ENCLAVE_NN_SERVE=127.0.0.1:29715'));
    assert.deepEqual(pc.forwards.map((f) => f.target), ['127.0.0.1:29714', '127.0.0.1:29715']);
    assert.ok(pc.envLines.includes('ENCLAVE_NN_PLAIN_ADDR=127.64.0.10:7411,127.64.0.11:7411'));
    assert.ok(pc.envLines.includes('ENCLAVE_NN_PLAIN_FILE=/rt/plain-local'), 'every session opens on a copy');
    assert.ok(pc.envLines.includes('ENCLAVE_NN_PLAIN_MODELS=qwen4-35b-a3b-gguf'));
    assert.equal(fs.readlinkSync(path.join(W, 'plain-models', 'qwen4-35b-a3b-gguf')), model);
    assert.throws(() => plainOnly({ root: t, W, name: 'x', plain: { gpu: 'GPU-1397d8cd', runtime: rt, dir: model }, volumes: [{ name: 'v', dir: '/x' }] }), /Vulkan device indices/);
    fs.rmSync(path.join(rt, 'backends', 'libggml-vulkan.so'));
    assert.throws(() => plainOnly({ root: t, W, name: 'x', plain: { gpu: '0', runtime: rt, dir: model }, volumes: [{ name: 'v', dir: '/x' }] }), /no backends/);
  } finally { fs.rmSync(t, { recursive: true, force: true }); }
});

// The owner port is read without blocking: a blocking read left in node's thread pool kept the device open after
// close(), so the run's next open (its host check) found the port "held by another program" (NucBox, 2026-12-22).
// A FIFO opened read-write stands in for the device: what is written comes back, so a request meets its own frame.
test('the owner port holds nothing after close, and a frame larger than the device buffer goes through whole', async () => {
  const { OwnerPort } = await import('../cli/linuxhost-local.mjs');
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-port-')), fifo = path.join(dir, 'port');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const port = await OwnerPort.open(fifo, { drainMs: 0 });
  const t0 = Date.now();
  // 512 KiB is eight times the pipe's buffer: written in parts while the poll drains them
  await assert.rejects(port.request({ op: 'hello' }, randomBytes(512 * 1024), { timeoutMs: 10000 }), /host: refused/);
  assert.ok(Date.now() - t0 < 5000);
  port.close();
  await assert.rejects(port.request({ op: 'hello' }), /closed/);
  // a program that opened and closed the port exits at once (a pending read would hold its event loop)
  const mod = new URL('../cli/linuxhost-local.mjs', import.meta.url).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const { OwnerPort } = await import(${JSON.stringify(mod)}); const p = await OwnerPort.open(${JSON.stringify(fifo)}, { drainMs: 0 }); p.close(); console.log('closed');`],
  { timeout: 5000, encoding: 'utf8' });
  assert.equal(r.signal, null, 'the program did not exit after close');
  assert.equal(r.stdout.trim(), 'closed');
  fs.rmSync(dir, { recursive: true, force: true });
});
