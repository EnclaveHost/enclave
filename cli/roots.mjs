// The roots the CLI carries (cli/roots): AMD's chains, each checked against the ARK pinned in relay/snp-verify.mjs, and
// Intel's SGX root CA (the root of TDX and SGX DCAP quotes), checked against the pin below, before use.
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

// Intel SGX Root CA, the root every TDX and SGX DCAP quote's PCK chain ends in. Downloaded 2026-12-18 from
// https://certificates.trustedservices.intel.com/Intel_SGX_Provisioning_Certification_RootCA.cer and byte-identical to
// the copy google/go-tdx-guest embeds (verify/trusted_root.pem). Self-signed EC P-256, valid 2018-05-21 to 2049-12-31.
export const INTEL_SGX_ROOT_SHA256 = '44a0196b2b99f889b8e149e95b807a350e7424964399e885a7cbb8ccfab674d3';
export function intelRoot() {
  const pem = fs.readFileSync(path.join(DIR, 'intel', 'Intel_SGX_Provisioning_Certification_RootCA.pem'), 'utf8');
  const c = new X509Certificate(pem);
  if (c.fingerprint256.replace(/:/g, '').toLowerCase() !== INTEL_SGX_ROOT_SHA256 || c.subject !== c.issuer || !c.verify(c.publicKey))
    throw new Error(`cli/roots/intel is not the pinned Intel SGX Root CA (${INTEL_SGX_ROOT_SHA256.slice(0, 16)}…)`);
  return pem;
}
