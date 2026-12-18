// cli/nvidia-ocsp.mjs against NVIDIA OCSP responses recorded from https://ocsp.ndis.nvidia.com/ (test/fixtures/nvidia/
// ocsp-recorded.json, over one fixed nonce), replayed: a good chain passes, and every way a response can be wrong is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { checkChain, revoke, buildRequest } from '../cli/nvidia-ocsp.mjs';
import { verifyGpu, parseReport } from '../cli/nvidia-gpu.mjs';

const F = (f) => fs.readFileSync(new URL(`./fixtures/nvidia/${f}`, import.meta.url), 'utf8');
const rec = JSON.parse(F('ocsp-recorded.json'));
const nonce = Buffer.from(rec.nonce, 'hex'), now = new Date(rec.recorded);
const replay = (edit = (b) => b) => async (url, o) => {
  const b64 = rec.exchanges[Buffer.from(o.body).toString('hex')];
  if (!b64) return new Response('', { status: 404 });
  return new Response(edit(Buffer.from(b64, 'base64')), { status: 200 });
};
const chainOf = (pem) => pem.split(/(?=-----BEGIN CERTIFICATE-----)/).filter((s) => s.includes('BEGIN')).map((s) => new X509Certificate(s));
const device = chainOf(F('hopperCertChain.txt'));
const report = Buffer.from(F('hopperAttestationReport.txt').trim(), 'hex');
const rims = { driver: F('NV_GPU_DRIVER_GH100_550.90.07.xml'), vbios: F('NV_GPU_VBIOS_1010_0200_882_96009F0001.xml') };
const verdict = () => verifyGpu({ report, certChain: F('hopperCertChain.txt'), nonce: parseReport(report).requestNonce, rims, now: new Date('2026-03-20') });

test("the H100's attestation chain is good (its per-boot leaf skipped, as NVIDIA does)", async () => {
  const r = await checkChain(device, { kind: 'device', fetchImpl: replay(), nonce, now });
  assert.equal(r.ok, true);
  assert.deepEqual(r.results.map((x) => x.status), ['good', 'good', 'good']);
});
test('a full verdict with revocation checked has no omissions left', async () => {
  const v = await revoke(verdict(), { fetchImpl: replay(), nonce, now });
  assert.equal(v.status, 'verified', v.reasons.join('\n'));
  assert.deepEqual(v.omissions, []);
  assert.match(v.reasons.at(-1), /none of the 9 certificates is revoked/);
  assert.equal(v.chains, undefined);
});
test('a forged signature, another nonce, an answer for another certificate, a stale answer: each is refused', async () => {
  const flip = (b) => { const c = Buffer.from(b); c[c.length - 300] ^= 1; return c; };
  await assert.rejects(checkChain(device, { kind: 'device', fetchImpl: replay(flip), nonce, now }), /signature does not verify|DER|not/);
  // the recorded answer for this certificate, asked with another nonce
  const other = Buffer.alloc(32, 7);
  const wrongNonce = async (url, o) => replay()(url, { body: buildRequest(device[1], device[2], nonce).der });
  await assert.rejects(checkChain(device, { kind: 'device', fetchImpl: wrongNonce, nonce: other, now }), /does not repeat this request's nonce/);
  // the answer for the next certificate up, given for this one
  const swapped = async (url, o) => replay()(url, { body: buildRequest(device[2], device[3], nonce).der });
  await assert.rejects(checkChain(device, { kind: 'device', fetchImpl: swapped, nonce, now }), /does not answer for this certificate|does not chain/);
  await assert.rejects(checkChain(device, { kind: 'device', fetchImpl: replay(), nonce, now: new Date(+now + 3 * 86400e3) }), /out of date|not valid now/);
});
test('a responder that cannot be reached leaves the verdict limited, never verified', async () => {
  const v = await revoke(verdict(), { fetchImpl: async () => { throw new Error('network down'); }, nonce, now });
  assert.equal(v.status, 'limited');
  assert.match(v.omissions[0], /could not be checked: network down/);
});
