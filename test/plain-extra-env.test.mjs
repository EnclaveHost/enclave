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
