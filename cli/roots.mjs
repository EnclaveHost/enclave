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

// NVIDIA's two roots for GPU confidential computing, as nvtrust ships them
// (guest_tools/gpu_verifiers/local_gpu_verifier/src/verifier/certs: verifier_device_root.pem, verifier_RIM_root.pem);
// their sha256 also stated in docs/security/independent-verifier-references.md. device: ends every GPU attestation
// chain; corim: ends the signing chain of every reference integrity manifest (RIM).
export const NVIDIA_DEVICE_ROOT_SHA256 = '102bf659d5419614c9d8e6aecebc80454eb26b1df6a769ac720b9a690b167b48';
export const NVIDIA_CORIM_ROOT_SHA256 = '12977b5115acb0381179279fffeb5a8c4d264971ebb32298023a465fa41df5d1';
export function nvidiaRoots() {
  const load = (f, want) => {
    const c = new X509Certificate(fs.readFileSync(path.join(DIR, 'nvidia', f), 'utf8'));
    if (c.fingerprint256.replace(/:/g, '').toLowerCase() !== want || c.subject !== c.issuer || !c.verify(c.publicKey))
      throw new Error(`cli/roots/nvidia/${f} is not the pinned root (${want.slice(0, 16)}…)`);
    return c;
  };
  return { device: load('NVIDIA_Device_Identity_CA.pem', NVIDIA_DEVICE_ROOT_SHA256), corim: load('NVIDIA_CoRIM_signing_Root_CA.pem', NVIDIA_CORIM_ROOT_SHA256) };
}
