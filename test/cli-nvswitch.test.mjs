// NVSwitch evidence and the NVLink fabric (cli/nvidia-gpu.mjs) against a real HGX system's evidence (test/fixtures/nvidia).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseReport, verifySwitch, verifyTopology, switchIdentity, switchRimId, gpuSwitchPdis } from '../cli/nvidia-gpu.mjs';

const F = (f) => fs.readFileSync(new URL(`./fixtures/nvidia/${f}`, import.meta.url), 'utf8');
const gpus = JSON.parse(F('hgx_gpu_evidence.json')), sws = JSON.parse(F('hgx_switch_evidence.json'));
const bios = F('NV_SWITCH_BIOS_5612_0002_890_9610730001.xml');
const now = new Date('2026-12-18T00:00:00Z');
const pem = (e) => Buffer.from(e.certificate, 'base64').toString();
const rep = (e) => Buffer.from(e.evidence, 'base64');
const pg = gpus.map((e) => parseReport(rep(e))), ps = sws.map((e) => parseReport(rep(e)));

test('each of the four NVSwitches verifies against its BIOS RIM', () => {
  for (const e of sws) {
    const v = verifySwitch({ report: rep(e), certChain: pem(e), nonce: Buffer.from(e.nonce, 'hex'), rims: { bios }, now });
    assert.equal(v.status, 'verified', v.reasons.join('\n'));
    assert.match(v.reasons.at(-1), /all 30 reference measurements match/);
  }
  assert.equal(switchRimId(ps[0]), 'NV_SWITCH_BIOS_5612_0002_890_9610730001');
});
test('a switch report with a bad signature, another nonce or no RIM is refused', () => {
  const e = sws[0];
  assert.match(verifySwitch({ report: rep(e), certChain: pem(e), nonce: Buffer.alloc(32), rims: { bios }, now }).reasons.at(-1), /does not answer this nonce/);
  const bad = Buffer.from(rep(e)); bad[bad.length - 3] ^= 1;
  assert.match(verifySwitch({ report: bad, certChain: pem(e), nonce: Buffer.from(e.nonce, 'hex'), rims: { bios }, now }).reasons.at(-1), /signature does not verify/);
  assert.match(verifySwitch({ report: rep(e), certChain: pem(e), nonce: Buffer.from(e.nonce, 'hex'), now }).reasons.at(-1), /no reference measurements/);
  const sdk = Buffer.from(F('switchAttestationReportInvalidSignature.txt').trim(), 'hex');
  assert.equal(verifySwitch({ report: sdk, certChain: pem(e), nonce: parseReport(sdk).requestNonce, rims: { bios }, now }).status, 'rejected');
});
test('the fabric: 8 GPUs whose NVLinks end on exactly the 4 attested switches, each reporting all 8', () => {
  const t = verifyTopology({ gpus: pg, switches: ps });
  assert.equal(t.status, 'verified', t.reasons.join('\n'));
  for (const p of pg) assert.equal(gpuSwitchPdis(p).length, 4);
  for (const p of ps) assert.equal(switchIdentity(p).gpuPdis.length, 8);
});
test('a missing switch, a missing GPU, or no switches at all is refused', () => {
  assert.match(verifyTopology({ gpus: pg, switches: ps.slice(1) }).reasons.at(-1), /switches that did not attest/);
  assert.match(verifyTopology({ gpus: pg.slice(1), switches: ps }).reasons.at(-1), /reports 8 GPUs, 7 attested/);
  assert.match(verifyTopology({ gpus: pg, switches: [] }).reasons.at(-1), /no switch attested/);
  assert.equal(verifyTopology({ gpus: pg, switches: [...ps, ps[0]] }).status, 'rejected');
});
