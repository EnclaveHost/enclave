// cli/nvidia-gpu.mjs verifyBridges: GPUs linked by an NVLink bridge with no NVSwitch. The link map is the host driver's
// (NVML), so the best a consistent map of attested cards earns is 'limited'; anything inconsistent is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyBridges } from '../cli/nvidia-gpu.mjs';

const card = (uuid, pci, peers, attested = true) => ({ uuid, pci, attested,
  links: peers.flatMap(([peer, n], k) => Array.from({ length: n }, (_, i) => ({ link: k * 10 + i, peer, type: 0 }))) });
// two H100 NVL pairs, four links each way (00000000: domains as NVML writes them, short ones as it sometimes does)
const A = card('GPU-a', '00000000:21:00.0', [['0000:41:00.0', 4]]), B = card('GPU-b', '00000000:41:00.0', [['00000000:21:00.0', 4]]);
const C = card('GPU-c', '00000000:81:00.0', [['00000000:C1:00.0', 4]]), D = card('GPU-d', '00000000:c1:00.0', [['00000000:81:00.0', 4]]);

test('no links: nothing to judge', () => {
  assert.equal(verifyBridges([card('GPU-x', '00000000:21:00.0', [])]).status, 'none');
});
test('two bridged pairs of attested cards: limited, both ends attested, the bridge itself said to be unattested', () => {
  const v = verifyBridges([A, B, C, D]);
  assert.equal(v.status, 'limited', v.reasons.join('\n'));
  assert.equal(v.pairs.length, 2);
  assert.match(v.reasons.join('\n'), /both ends of every bridge attested/);
  assert.match(v.reasons.at(-1), /the bridge itself is not attested/);
});
test('a one-sided link, a count mismatch, a link out of the set, an unattested end or an unknown device: refused', () => {
  assert.match(verifyBridges([A, card('GPU-b', '00000000:41:00.0', [])]).reasons.at(-1), /states 4 NVLinks to GPU-b, which states 0 back/);
  assert.match(verifyBridges([A, card('GPU-b', '00000000:41:00.0', [['00000000:21:00.0', 2]])]).reasons.at(-1), /which states 2 back/);
  assert.match(verifyBridges([A]).reasons.at(-1), /not one of the cards serving this mode/);
  assert.match(verifyBridges([A, card('GPU-b', '00000000:41:00.0', [['00000000:21:00.0', 4]], false)]).reasons.at(-1), /did not attest: GPU-b/);
  const odd = { ...A, links: [{ link: 0, peer: '00000000:41:00.0', type: 255 }] };
  assert.match(verifyBridges([odd, B]).reasons.at(-1), /unknown type/);
});
test("NVSwitch ports are left to the switch fabric check", () => {
  const s = { ...card('GPU-s', '00000000:21:00.0', []), links: [{ link: 0, peer: '00000000:05:00.0', type: 2 }] };
  assert.equal(verifyBridges([s]).status, 'none');
});
