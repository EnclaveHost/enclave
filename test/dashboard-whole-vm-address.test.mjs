// The dashboard's rule for a whole-VM row's address (site/components/deployments/deployments.js): an SEV-SNP
// whole-VM version without a declared browser address has none, but a version that lists a Linux Shield launch is
// served under its app name by the host, so its row keeps the address and Open link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../site/components/deployments/deployments.js', import.meta.url), 'utf8');
const take = (name) => { const start = src.indexOf(`function ${name}(`); return src.slice(start, src.indexOf('\n}', start) + 2); };
// Run the real functions without booting the dashboard's wallet imports: one catalog entry stands in for the store.
const rule = (config) => new Function('parseCatalogRef', 'STORE', `${take('versionConfigOf')}\n${take('listsLinuxShieldLaunch')}\n${take('wholeVmWithoutAddress')}\nreturn wholeVmWithoutAddress;`)(
  () => ({ appId: 'a', index: 0 }), { byId: { a: { versions: [{ config: JSON.stringify(config) }] } } })('catalog://a/0');
const root = { rootHash: 'ab'.repeat(32) }, linux = { launchDigest: 'cd'.repeat(32), guestSvn: 1 }, hyperv = { bootDigest: 'ef'.repeat(32), guestSvn: 1 };

test('an SEV-SNP whole-VM version without a declared address has none; with one it has', () => {
  assert.equal(rule({ runtime: 'sev-snp-vm', image: root, snp: { measurements: { 8: 'aa'.repeat(48) } } }), true);
  assert.equal(rule({ runtime: 'sev-snp-vm', image: root, endpoints: { web: '/' } }), false);
});

test('a version that lists a Linux Shield launch has its address, in the one list or in the older section', () => {
  assert.equal(rule({ runtime: 'sev-snp-vm', image: root, shield: { launch: [linux] } }), false);
  assert.equal(rule({ runtime: 'sev-snp-vm', image: root, shield: { launch: [hyperv, linux] } }), false);
  assert.equal(rule({ runtime: 'sev-snp-vm', image: root, linuxHost: { launch: [linux] } }), false);
  assert.equal(rule({ runtime: 'sev-snp-vm', image: root, shield: { launch: [hyperv] } }), true, 'a Hyper-V boot alone is not a Linux host launch');
});

test('anything that is not a whole-VM version is never marked as having no address', () => {
  assert.equal(rule({ wasi: '0.2' }), false);
  assert.equal(rule({}), false);
});
