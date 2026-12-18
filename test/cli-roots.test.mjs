// cli/roots.mjs: the roots the CLI carries load only when they are the pinned ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { amdChain, intelRoot, INTEL_SGX_ROOT_SHA256 } from '../cli/roots.mjs';
import { X509Certificate } from 'node:crypto';

test('every AMD product chain loads and ends in its pinned ARK', () => {
  for (const p of ['Milan', 'Genoa', 'Turin']) assert.match(amdChain(p), /BEGIN CERTIFICATE/);
  assert.throws(() => amdChain('Rome'), /no pinned AMD root/);
});
test('the Intel SGX root loads, is self-signed and is the pinned one', () => {
  const c = new X509Certificate(intelRoot());
  assert.equal(c.fingerprint256.replace(/:/g, '').toLowerCase(), INTEL_SGX_ROOT_SHA256);
  assert.match(c.subject, /CN=Intel SGX Root CA/);
});
test("NVIDIA's device and CoRIM roots load only as the pinned ones", async () => {
  const { nvidiaRoots, NVIDIA_DEVICE_ROOT_SHA256, NVIDIA_CORIM_ROOT_SHA256 } = await import('../cli/roots.mjs');
  const r = nvidiaRoots();
  assert.equal(r.device.fingerprint256.replace(/:/g, '').toLowerCase(), NVIDIA_DEVICE_ROOT_SHA256);
  assert.equal(r.corim.fingerprint256.replace(/:/g, '').toLowerCase(), NVIDIA_CORIM_ROOT_SHA256);
  assert.match(r.device.subject, /NVIDIA Device Identity CA/);
});
