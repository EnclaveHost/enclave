// cli/engine-paths.mjs: each device gets an engine build that has code for it, and a tier from whether it holds the
// model. No GPU is needed: devices and runtimes are given as data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNvidiaSmi, readPaths, pathScore, choosePath, planTiers } from '../cli/engine-paths.mjs';

// this host on 2026-12-18: two V100-class cards and a 3070 Ti
const SMI = `0, GPU-1397d8cd-27ae-e1a6-a7ed-e485e7ca002c, Tesla V100-PCIE-32GB, 7.0, 32768
1, GPU-042eb279-e6e6-9866-5823-015b8d26946a, Tesla PG500-216, 7.0, 32768
2, GPU-740c5d3d-ddbc-18af-8ef1-b9ba35d929a9, NVIDIA GeForce RTX 3070 Ti, 8.6, 8192
`;
const devs = parseNvidiaSmi(SMI);
const VOLTA = { dir: '/rt/nnrt-gpu-volta', id: 'nvidia-volta', vendor: 'nvidia', backend: 'cuda', sm: [70] };
const AMPERE = { dir: '/rt/nnrt-gpu-ampere', id: 'nvidia-ampere', vendor: 'nvidia', backend: 'cuda', sm: [86] };
const GiB = 1024 ** 3;

test('nvidia-smi rows parse into devices with compute capability and memory', () => {
  assert.equal(devs.length, 3);
  assert.deepEqual(devs[2], { vendor: 'nvidia', index: 2, uuid: 'GPU-740c5d3d-ddbc-18af-8ef1-b9ba35d929a9', name: 'NVIDIA GeForce RTX 3070 Ti', cc: [8, 6], memMiB: 8192 });
  assert.deepEqual(parseNvidiaSmi('No devices were found\n'), []);
});

test('a cubin runs on its own major with an equal or higher minor, never across majors', () => {
  const card = (cc) => ({ vendor: 'nvidia', cc });
  assert.ok(pathScore(card([8, 6]), AMPERE) > 0);                    // 3070 Ti: exact
  assert.ok(pathScore(card([8, 9]), AMPERE) > 0);                    // Ada can run sm_86 code
  assert.equal(pathScore(card([8, 0]), AMPERE), null);               // A100 (8.0) cannot run sm_86
  assert.equal(pathScore(card([7, 0]), AMPERE), null);               // V100 cannot run sm_86
  assert.equal(pathScore(card([8, 6]), VOLTA), null);                // 3070 Ti cannot run a sm_70-only cubin
  const multi = { ...AMPERE, sm: [80, 86] };
  assert.ok(pathScore(card([8, 6]), multi) > pathScore(card([8, 6]), { ...AMPERE, sm: [80] }));  // exact beats lower minor
});

test('each card gets the build made for it; one without code says so', () => {
  assert.equal(choosePath(devs[0], [VOLTA, AMPERE]).path.id, 'nvidia-volta');
  assert.equal(choosePath(devs[2], [VOLTA, AMPERE]).path.id, 'nvidia-ampere');
  const none = choosePath(devs[2], [VOLTA]);
  assert.equal(none.path, null);
  assert.match(none.why, /3070 Ti .*compute capability 8\.6.*no engine build has code for it; installed: nvidia-volta \(sm_70\)/);
});

test('cards that hold the model are primary; a small card is overflow; the Shield card is left alone', () => {
  const p = planTiers({ devices: devs, paths: [VOLTA, AMPERE], modelBytes: 25.4 * GiB, kvBytes: 2 * GiB, exclude: ['GPU-042eb279-e6e6-9866-5823-015b8d26946a'] });
  assert.deepEqual(p.primary.map((x) => x.dev.index), [0]);
  assert.deepEqual(p.overflow.map((x) => [x.dev.index, x.path.id]), [[2, 'nvidia-ampere']]);
  assert.deepEqual(p.skipped, []);
  const noAmpere = planTiers({ devices: devs, paths: [VOLTA], modelBytes: 25.4 * GiB });
  assert.deepEqual(noAmpere.overflow, []);
  assert.equal(noAmpere.skipped.length, 1);
});

test('runtimes say what they run on in path.json; an older Volta install is still recognised by name', () => {
  const files = {
    '/rt': null,
    '/rt/nnrt-gpu-volta/wasmtime': '', '/rt/nnrt-gpu-ampere/wasmtime': '', '/rt/nnrt-mystery/wasmtime': '',
    '/rt/nnrt-gpu-ampere/path.json': JSON.stringify({ id: 'nvidia-ampere', vendor: 'nvidia', backend: 'cuda', sm: [86] }),
  };
  const io = {
    exists: (p) => p in files,
    readFile: (p) => files[p],
    list: () => ['nnrt-gpu-volta', 'nnrt-gpu-ampere', 'nnrt-mystery', 'bin'],
  };
  const ps = readPaths('/rt', io);
  assert.deepEqual(ps.map((p) => [p.id, p.sm]), [['nvidia-ampere', [86]], ['nvidia-volta', [70]]]);   // nnrt-mystery: unlabelled, not chosen
});
