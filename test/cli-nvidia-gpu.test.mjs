// cli/nvidia-gpu.mjs against real NVIDIA evidence (test/fixtures/nvidia): an H100's report verifies with its RIMs, and
// every way of getting it wrong is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseReport, verifyGpu, verifyRim, rimIds } from '../cli/nvidia-gpu.mjs';

const F = (f) => fs.readFileSync(new URL(`./fixtures/nvidia/${f}`, import.meta.url), 'utf8');
const report = Buffer.from(F('hopperAttestationReport.txt').trim(), 'hex'), certChain = F('hopperCertChain.txt');
const rims = { driver: F('NV_GPU_DRIVER_GH100_550.90.07.xml'), vbios: F('NV_GPU_VBIOS_1010_0200_882_96009F0001.xml') };
const now = new Date('2026-03-20T00:00:00Z');   // inside the RIM signers' validity
const nonce = parseReport(report).requestNonce;

test('the report parses into what NVIDIA reports, and names its RIMs', () => {
  const p = parseReport(report);
  assert.equal(p.driverVersion, '550.90.07'); assert.equal(p.vbiosVersion, '96.00.9f.00.01');
  assert.equal(p.measurements.filter(Boolean).length, 64);
  assert.deepEqual(rimIds(p), { driver: 'NV_GPU_DRIVER_GH100_550.90.07', vbios: 'NV_GPU_VBIOS_1010_0200_882_96009F0001' });
});
test('an H100 report with its RIMs verifies', () => {
  const v = verifyGpu({ report, certChain, nonce, rims, now });
  assert.equal(v.status, 'verified', v.reasons.join('\n'));
  assert.match(v.reasons.at(-1), /all 33 reference measurements match/);
  assert.deepEqual(v.omissions, ['certificate revocation (NVIDIA OCSP) is not checked']);
});
test('another nonce, a changed byte, a wrong RIM, an expired RIM signer: each is refused', () => {
  assert.match(verifyGpu({ report, certChain, nonce: Buffer.alloc(32), rims, now }).reasons.at(-1), /does not answer this nonce/);
  const sig = Buffer.from(report); sig[sig.length - 5] ^= 1;
  assert.match(verifyGpu({ report: sig, certChain, nonce, rims, now }).reasons.at(-1), /signature does not verify/);
  assert.match(verifyGpu({ report, certChain, nonce, rims: { ...rims, vbios: F('1010_0200_882_96005E0001_PROD.swidtag') }, now: new Date('2024-06-22') }).reasons.at(-1), /VBIOS RIM is for 96.00.5e.00.01/);
  assert.match(verifyGpu({ report, certChain, nonce, rims }).reasons.at(-1), /HCC RIM L4 Signer is not valid/);
  assert.equal(verifyGpu({ report, certChain: certChain.split(/(?=-----BEGIN)/).slice(1).join(''), nonce, rims, now }).status, 'rejected');
});
test('a RIM with one changed measurement or signature byte is refused', () => {
  assert.throws(() => verifyRim(rims.vbios.replace(/Hash0="([0-9a-f])/, (m, c) => `Hash0="${c === '0' ? '1' : '0'}`), { now }), /digest does not match/);
  assert.throws(() => verifyRim(rims.vbios.replace(/<ds:SignatureValue>([A-Za-z0-9+/])/, (m, c) => `<ds:SignatureValue>${c === 'A' ? 'B' : 'A'}`), { now }), /signature does not verify/);
  assert.equal(verifyRim(rims.driver, { now }).version, '550.90.07');
});
