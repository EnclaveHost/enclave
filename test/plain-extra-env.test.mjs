import test from 'node:test';
import assert from 'node:assert/strict';
import { plainExtraEnv } from '../cli/run-local.mjs';

test('ENCLAVE_PLAIN_EXTRA_ENV passes only the ggml CUDA-graph knobs to the plain engine copies', () => {
  assert.deepEqual(plainExtraEnv(''), []);
  assert.deepEqual(plainExtraEnv(undefined), []);
  assert.deepEqual(plainExtraEnv('GGML_CUDA_DISABLE_GRAPHS=1; GGML_CUDA_GRAPH_IDLE_SEC=20'),
    ['-E', 'GGML_CUDA_DISABLE_GRAPHS=1', '-E', 'GGML_CUDA_GRAPH_IDLE_SEC=20']);
  for (const bad of ['LD_PRELOAD=/tmp/x.so', 'CUDA_VISIBLE_DEVICES=1', 'GGML_CUDA_DISABLE_GRAPHS=1 rm -rf', 'GGML_CUDA_GRAPH_IDLE_SEC=$(id)'])
    assert.throws(() => plainExtraEnv(bad), /ENCLAVE_PLAIN_EXTRA_ENV/);
});

test('ENCLAVE_SHIELD_WORKER_ENV passes only the worker yield settings', async () => {
  const { shieldWorkerEnv } = await import('../cli/run-local.mjs');
  assert.deepEqual(shieldWorkerEnv(''), []);
  assert.deepEqual(shieldWorkerEnv('SHIELDED_YIELD=0'), ['-E', 'SHIELDED_YIELD=0']);
  assert.deepEqual(shieldWorkerEnv('SHIELDED_YIELD=1;SHIELDED_YIELD_DUTY=0.5'), ['-E', 'SHIELDED_YIELD=1', '-E', 'SHIELDED_YIELD_DUTY=0.5']);
  for (const bad of ['SHIELDED_YIELD=off', 'SHIELDED_GRAPH_CACHE_ENTRIES=1', 'LD_PRELOAD=/x', 'SHIELDED_YIELD=0;rm'])
    assert.throws(() => shieldWorkerEnv(bad), /ENCLAVE_SHIELD_WORKER_ENV/);
});

test('ENCLAVE_PLAIN_MODELS_EXTRA names guest volumes for the plain copies, each with a .gguf', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { plainExtraModels } = await import('../cli/run-local.mjs');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pem-')), m = path.join(d, 'small'); fs.mkdirSync(m); fs.writeFileSync(path.join(m, 'x.gguf'), 'g');
  const vols = [{ name: 'big' }, { name: 'small' }];
  assert.deepEqual(plainExtraModels(vols, ''), []);
  assert.deepEqual(plainExtraModels(vols, `small=${m}`), [{ name: 'small', dir: m }]);
  assert.throws(() => plainExtraModels(vols, `other=${m}`), /not one of this guest's volumes/);
  assert.throws(() => plainExtraModels(vols, `big=${m}`), /already the main/);
  assert.throws(() => plainExtraModels(vols, `small=${d}`), /no \.gguf/);
  assert.throws(() => plainExtraModels(vols, 'small=relative/dir'), /name=\/absolute\/dir/);
  // @GPU: a plain copy of its own on that card
  assert.deepEqual(plainExtraModels(vols, `small=${m}@GPU-740c5d3d-ddbc-18af-8ef1-b9ba35d929a9`), [{ name: 'small', dir: m, gpu: 'GPU-740c5d3d-ddbc-18af-8ef1-b9ba35d929a9' }]);
  assert.throws(() => plainExtraModels(vols, `small=${m}@1`), /name=\/absolute\/dir\[@GPU-UUID\]/);
  assert.throws(() => plainExtraModels(vols, `small=${m}@GPU-x;y`), /not name=/);
  fs.rmSync(d, { recursive: true });
});
