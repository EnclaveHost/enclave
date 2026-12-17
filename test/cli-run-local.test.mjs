// cli/run-local.mjs: which backend a machine gets, and that nothing unattested is offered in its place. The guest
// path itself needs SEV-SNP hardware and is exercised by hand (enclave run isolation/m2/app); these are the parts
// that must hold on every machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectBackend, list, stop, start, parseVolumes, parseForwards } from '../cli/run-local.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'enclave.mjs');
const sevFile = (v) => (p) => { if (p === '/sys/module/kvm_amd/parameters/sev_snp') { if (v == null) throw new Error('ENOENT'); return v; } throw new Error('unexpected ' + p); };

test('an SNP host with /dev/sev access gets the snp backend', () => {
  assert.deepEqual(detectBackend({ platform: 'linux', readFile: sevFile('Y\n'), access: () => {} }), { backend: 'snp' });
});

test('a Linux host without SNP is refused, not given a plain guest', () => {
  for (const v of ['N\n', null]) {
    const r = detectBackend({ platform: 'linux', readFile: sevFile(v), access: () => {} });
    assert.equal(r.backend, null);
    assert.match(r.why, /no plain tier/);
  }
});

test('SNP without /dev/sev access says how to fix it', () => {
  const r = detectBackend({ platform: 'linux', readFile: sevFile('Y'), access: () => { throw new Error('EACCES'); } });
  assert.equal(r.backend, null);
  assert.match(r.why, /host-setup\.sh/);
});

test('Windows and other platforms name what is missing', () => {
  assert.match(detectBackend({ platform: 'win32' }).why, /vbslike/);
  assert.equal(detectBackend({ platform: 'darwin' }).backend, null);
});

test('a bad name is refused before anything is built', async () => {
  for (const name of ['', 'Has-Caps', '-lead', 'a'.repeat(32), 'sp ace'])
    await assert.rejects(start({ root: '/nonexistent', input: 'x.wasm', name }), /a name is/);
});

test('ps and stop with an empty state directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enclave-run-test-'));
  const was = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
  try {
    assert.deepEqual(list(), []);
    assert.throws(() => stop('nothing'), /no local guest named/);
    const out = execFileSync(process.execPath, [CLI, 'ps'], { encoding: 'utf8', env: { ...process.env, XDG_STATE_HOME: dir } });
    assert.match(out, /no local guests/);
  } finally { if (was === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = was; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('run without an app prints usage and exits non-zero, offline', () => {
  const r = spawnSync(process.execPath, [CLI, 'run'], { encoding: 'utf8', env: { ...process.env, ENCLAVE_ADDRESS_BOOK: '' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /usage: enclave run/);
});

test('--volume takes names from the store, NAME=DIR, and refuses a bad name', () => {
  assert.deepEqual(parseVolumes('a-model,b.gguf=/tmp/x', '/store'), [{ name: 'a-model', dir: '/store/a-model' }, { name: 'b.gguf', dir: '/tmp/x' }]);
  assert.deepEqual(parseVolumes('', '/store'), []);
  assert.deepEqual(parseVolumes(undefined, '/store'), []);
  assert.throws(() => parseVolumes('../etc', '/store'), /not a model volume name/);
  assert.throws(() => parseVolumes('Bad Name', '/store'), /not a model volume name/);
});

test('--forward takes NAME:PORT=HOST:PORT and refuses anything else', () => {
  assert.deepEqual(parseForwards('api.example.com:443=api.example.com:443,machine:80=127.0.0.1:18700'),
    [{ name: 'api.example.com', port: 443, target: 'api.example.com:443' }, { name: 'machine', port: 80, target: '127.0.0.1:18700' }]);
  assert.deepEqual(parseForwards(''), []);
  for (const bad of ['machine=127.0.0.1:1', 'Machine:80=127.0.0.1:1', 'm:0=h:1', 'm:80=nohostport', 'm:80=a b:1'])
    assert.throws(() => parseForwards(bad), /--forward takes/);
});
