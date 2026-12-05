// What a Linux host does for an app once its guest is admitted (docs/design/linux-shield-host.md, item 5 of "Hosting
// apps"; LAB): get the guest's own key a certificate for the app's name, and tell this host's network agent about it.
//
//   the certificate   the guest made the key; this host never holds it. Over a connection pinned to the key the
//                     guest's report named, the host reads the guest's request, signs the relay's issue message as the
//                     operator (relay/certs.js), and hands the chain back to the guest, which checks it before serving
//                     it. The same exchange as the SNP whole-VM manager's (rpc/snp/vm-manager.mjs certify).
//   the agent         network/privacy-agent.mjs with a linuxHost section: one entry per running app and, beside it, the
//                     expectation its probe judges the guest by (the version's own, and the loopback port).
import https from 'node:https';
import { createHash, X509Certificate } from 'node:crypto';
import path from 'node:path';

const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
export const APP_ZONE = 'app.enclave.host';
export const appNameFor = (deploymentId, zone = APP_ZONE) => `${String(deploymentId).toLowerCase().slice(2, 10)}.${zone}`;

/** One HTTPS request to the guest's front on the loopback, refused unless the connection presents exactly `spkiSha256`. */
export function pinnedRequest({ port, spkiSha256, servername, method = 'GET', pathName, body = null, headers = {}, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, servername, method, path: pathName, headers: { host: servername, ...headers }, rejectUnauthorized: false, agent: false, timeout: timeoutMs }, (res) => {
      const key = res.socket.getPeerX509Certificate()?.publicKey.export({ format: 'der', type: 'spki' });
      if (!key || sha256hex(key) !== spkiSha256) { res.destroy(); return reject(new Error('the guest presented another key than its report named')); }
      const chunks = []; let n = 0;
      res.on('data', (b) => { n += b.length; if (n > 262144) res.destroy(new Error('the guest\'s answer is too large')); else chunks.push(b); });
      res.once('error', reject); res.once('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('timeout', () => req.destroy(new Error('the guest did not answer in time'))); req.once('error', reject);
    req.end(body ?? undefined);
  });
}

/**
 * One pass. -> { installed: true, notAfter, renewAt } | { ordered: true, retryMs } | { none: true } (the image asks for none)
 *   sign(message) -> the operator's personal_sign   csr: { parse, message } (relay/certs.js parseCsr, issueMessage)
 */
export async function certifyLinuxHostApp({ port, spkiSha256, name, endpoint, relay, sign, csr, fetch = globalThis.fetch, request = pinnedRequest, now = Date.now }) {
  const ask = (o) => request({ port, spkiSha256, servername: name, ...o });
  const got = await ask({ pathName: '/.well-known/enclave-csr' });
  if (got.status === 404) return { none: true };
  if (got.status !== 200) throw new Error(`the guest's certificate request answered ${got.status}`);
  const req = csr.parse(got.text, name);   // exactly CN == SAN == the app name, or it throws
  if (req.spkiHash !== spkiSha256) throw new Error('the guest\'s certificate request is not for its attested key');
  const ts = Math.floor(now() / 1000), opSig = await sign(csr.message(name, endpoint, req.spkiHash, ts));
  const r = await fetch(relay + '/v1/certs/issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, csr: got.text, endpoint, ts, opSig }), signal: AbortSignal.timeout(120_000) });
  const j = await r.json().catch(() => ({}));
  if (r.status === 202) return { ordered: true, retryMs: Math.max(5, Number(j.retryAfterSec) || 60) * 1000 };
  if (r.status !== 200 || typeof j.certPem !== 'string') throw new Error(`the certificate service answered ${r.status}${j.code ? ` (${j.code})` : ''}`);
  const leaf = new X509Certificate(j.certPem);
  if (sha256hex(leaf.publicKey.export({ type: 'spki', format: 'der' })) !== spkiSha256) throw new Error('the issued certificate is not for the guest\'s key');
  const put = await ask({ method: 'POST', pathName: '/.well-known/enclave-cert', body: j.certPem, headers: { 'content-type': 'application/x-pem-file', 'content-length': String(Buffer.byteLength(j.certPem)) } });
  let ans = {}; try { ans = JSON.parse(put.text); } catch { /* not JSON: refused below */ }
  if (put.status !== 200 || ans.installed !== true) throw new Error(`the guest refused the chain: ${ans.error || put.status}`);
  const from = Date.parse(leaf.validFrom), to = Date.parse(leaf.validTo);
  return { installed: true, notAfter: to, renewAt: from + (to - from) * 2 / 3 };
}

/**
 * The network agent's configuration for this host. `apps`: [{ deploymentId, appRef, configCid, expected, port }], where
 * `expected` is the version's expectation (snpVmExpectation). -> { config, expectedFiles: [[file, object]] }
 * Everything named here is public or a path; the operator key stays in its file.
 */
export function linuxHostAgentConfig({ stateDir, lib = '/usr/lib/enclave', operatorKeyFile, runner, endpoint, relayBase, addressBook, rpc, checkers, directories, dns, policyFile, tpmDir, zone = APP_ZONE, apps = [] }) {
  if (!Array.isArray(checkers) || !checkers.length || checkers.some((c) => !/^0x[0-9a-f]{40}$/.test(c))) throw new Error('trusted checker addresses are required');
  if (!Array.isArray(rpc) || !rpc.length || !Array.isArray(dns) || !dns.length) throw new Error('chain RPCs and DNS resolvers are required');
  const expectedFiles = [], entries = [];
  for (const a of apps) {
    const file = path.join(stateDir, 'expected', a.deploymentId + '.json');
    expectedFiles.push([file, { appRef: a.appRef, configCid: String(a.configCid ?? ''), ...a.expected, snpVm: { port: a.port } }]);
    entries.push({ deploymentId: a.deploymentId, names: [appNameFor(a.deploymentId, zone)], expectedFile: file, internetMode: 'enclave-network' });
  }
  const config = { version: 2, directory: path.join(stateDir, 'state'), operatorKeyFile, runner, endpoint, apps: entries,
    chain: { addressBook, rpc }, linuxHost: { policyFile, tpmTool: path.join(lib, 'tpm-evidence.sh'), tpmDir }, dns, mirror: relayBase,
    enclaveNetwork: { relay: relayBase, checkers, apps: 'all', control: true, wgBinary: path.join(lib, 'enclave-wg'), nodeBinary: process.execPath,
      workerModule: path.join(lib, 'windows-circuit-worker.mjs'), ...(directories?.length ? { directories } : {}) } };
  return { config, expectedFiles };
}
