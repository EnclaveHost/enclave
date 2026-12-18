// The AMD roots the CLI carries (cli/roots/amd), each checked against the ARK pinned in relay/snp-verify.mjs before use.
import fs from 'node:fs';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AMD_ARK_SHA256 } from '../relay/snp-verify.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'roots');
export function amdChain(product) {
  const want = AMD_ARK_SHA256.get(product);
  if (!want) throw new Error(`no pinned AMD root for product ${JSON.stringify(product)}`);
  const pem = fs.readFileSync(path.join(DIR, 'amd', `${product}-cert_chain.pem`), 'utf8');
  const certs = pem.split(/(?=-----BEGIN CERTIFICATE-----)/).filter((s) => s.includes('CERTIFICATE')).map((s) => new X509Certificate(s));
  const ark = certs.find((c) => c.subject === c.issuer);
  const fp = ark && ark.fingerprint256.replace(/:/g, '').toLowerCase();
  if (certs.length !== 2 || fp !== want) throw new Error(`cli/roots/amd/${product}-cert_chain.pem is not ASK + the pinned ARK (${want.slice(0, 16)}…)`);
  return pem;
}
