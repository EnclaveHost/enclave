// cli/nvidia-ocsp.mjs: certificate revocation for NVIDIA's attestation and RIM signing chains, through NVIDIA's OCSP
// responder (https://ocsp.ndis.nvidia.com/), on the rules NVIDIA's own verifier applies (nvtrust local_gpu_verifier
// cc_admin_utils.ocsp_certificate_chain_validation):
//   - every certificate of a chain except its root is asked about (and, in a device's attestation chain, except its leaf:
//     the per-boot key the device's firmware derives is not issued through NVIDIA's CA, so it has no OCSP entry);
//   - the request names it by a SHA-384 CertID (issuer name hash, issuer key hash, serial) and carries a fresh 32-byte
//     nonce as a critical extension;
//   - the response must be successful, signed (ECDSA, SHA-384) by a responder certificate that chains to the same root,
//     answer for that CertID, repeat the nonce, be current (thisUpdate not in the future, nextUpdate not passed), and
//     say good. Revoked (any reason, a hold included) or unknown is a failure.
import { X509Certificate, createHash, randomBytes, verify as cryptoVerify } from 'node:crypto';
import { tlv, children, bytes, whole, oid, time, equalBytes, toHex } from '../verifier/der.mjs';

export const OCSP_URL = 'https://ocsp.ndis.nvidia.com/';
const OID = { sha384: '2.16.840.1.101.3.4.2.2', basic: '1.3.6.1.5.5.7.48.1.1', nonce: '1.3.6.1.5.5.7.48.1.2', ecdsaSha384: '1.2.840.10045.4.3.3', ocspSigning: '1.3.6.1.5.5.7.3.9' };
const REASONS = ['unspecified', 'keyCompromise', 'cACompromise', 'affiliationChanged', 'superseded', 'cessationOfOperation', 'certificateHold', '(7)', 'removeFromCRL', 'privilegeWithdrawn', 'aACompromise'];

// ---- DER writing: only what an OCSP request needs
const len = (n) => n < 0x80 ? Buffer.from([n]) : (() => { const b = []; for (let x = n; x > 0; x = Math.floor(x / 256)) b.unshift(x & 0xff); return Buffer.from([0x80 | b.length, ...b]); })();
const enc = (tag, ...parts) => { const body = Buffer.concat(parts.map((p) => Buffer.from(p))); return Buffer.concat([Buffer.from([tag]), len(body.length), body]); };
const encOid = (s) => { const a = s.split('.').map(Number); const out = [40 * a[0] + a[1]];
  for (const v of a.slice(2)) { const t = []; let x = v; do { t.unshift(x & 0x7f); x = Math.floor(x / 128); } while (x > 0); for (let i = 0; i < t.length - 1; i++) t[i] |= 0x80; out.push(...t); }
  return enc(0x06, Buffer.from(out)); };
const SEQ = 0x30, OCTET = 0x04, INT = 0x02, BOOL = 0x01;

// the parts of a certificate a CertID is made of
function certParts(cert) {
  const der = cert.raw;
  const root = tlv(der, 0), [tbs] = children(der, root);
  const f = children(der, tbs);
  const i = f[0].tag === 0xa0 ? 1 : 0;   // [0] version
  return { serial: bytes(der, f[i]), issuerName: whole(der, f[i + 2]), subjectName: whole(der, f[i + 4]), spki: f[i + 5], der };
}
const keyBits = (p) => { const [, bits] = children(p.der, p.spki); return bytes(p.der, bits).subarray(1); };   // BIT STRING minus the unused-bits byte
const sha384 = (b) => createHash('sha384').update(b).digest();

export function certId(cert, issuer) {
  const c = certParts(cert), is = certParts(issuer);
  return { alg: OID.sha384, nameHash: sha384(c.issuerName), keyHash: sha384(keyBits(is)), serial: c.serial };
}
export function buildRequest(cert, issuer, nonce = randomBytes(32)) {
  const id = certId(cert, issuer);
  const cid = enc(SEQ, enc(SEQ, encOid(OID.sha384)), enc(OCTET, id.nameHash), enc(OCTET, id.keyHash), enc(INT, id.serial));
  const ext = enc(SEQ, encOid(OID.nonce), enc(BOOL, [0xff]), enc(OCTET, enc(OCTET, nonce)));
  const tbs = enc(SEQ, enc(SEQ, enc(SEQ, cid)), enc(0xa2, enc(SEQ, ext)));
  return { der: enc(SEQ, tbs), nonce, id };
}

// ---- the response
export function parseResponse(der) {
  der = Buffer.from(der);
  const top = children(der, tlv(der, 0));
  const status = bytes(der, top[0])[0];
  if (status !== 0) return { status, error: ['successful', 'malformedRequest', 'internalError', 'tryLater', '(4)', 'sigRequired', 'unauthorized'][status] || `status ${status}` };
  const rb = children(der, children(der, top[1])[0]);
  if (oid(der, rb[0]) !== OID.basic) throw new Error('OCSP: not a basic response');
  const basic = bytes(der, rb[1]);
  const [tbs, sigAlg, sig, certsTag] = children(basic, tlv(basic, 0));
  const sigAlgOid = oid(basic, children(basic, sigAlg)[0]);
  const signature = bytes(basic, sig).subarray(1);
  const certs = certsTag ? children(basic, children(basic, certsTag)[0]).map((n) => new X509Certificate(whole(basic, n))) : [];
  const t = children(basic, tbs);
  let k = t[0].tag === 0xa0 ? 1 : 0;   // [0] version
  k++;                                  // responderID
  const producedAt = time(basic, t[k++]);
  const single = children(basic, t[k++]).map((sr) => {
    const p = children(basic, sr);
    const cid = children(basic, p[0]);
    const st = p[1];
    const out = { alg: oid(basic, children(basic, cid[0])[0]), nameHash: bytes(basic, cid[1]), keyHash: bytes(basic, cid[2]), serial: bytes(basic, cid[3]),
      status: st.tag === 0x80 ? 'good' : st.tag === 0xa1 ? 'revoked' : st.tag === 0x82 ? 'unknown' : `tag ${st.tag}`, thisUpdate: time(basic, p[2]), nextUpdate: null };
    if (st.tag === 0xa1) {
      const ri = children(basic, st);
      out.revokedAt = time(basic, ri[0]);
      if (ri[1]) out.reason = REASONS[bytes(basic, children(basic, ri[1])[0])[0]] || 'unknown reason';
    }
    for (const x of p.slice(3)) if (x.tag === 0xa0) out.nextUpdate = time(basic, children(basic, x)[0]);
    return out;
  });
  let nonce = null;
  for (const x of t.slice(k)) if (x.tag === 0xa1) {
    for (const e of children(basic, children(basic, x)[0])) {
      const ef = children(basic, e);
      if (oid(basic, ef[0]) === OID.nonce) { const v = bytes(basic, ef[ef.length - 1]); nonce = v[0] === OCTET ? bytes(v, tlv(v, 0)) : v; }
    }
  }
  return { status: 0, tbs: whole(basic, tbs), sigAlg: sigAlgOid, signature, certs, producedAt, single, nonce };
}

// Is `cert` (issued by chain[i + 1]) good? chain: leaf first, ending in the pinned root.
export async function checkCert(chain, i, { fetchImpl = globalThis.fetch, now = new Date(), url = OCSP_URL, timeoutMs = 10000, nonce } = {}) {
  const cert = chain[i], issuer = chain[i + 1];
  const name = cert.subject.split('\n').pop();
  const req = buildRequest(cert, issuer, nonce);   // nonce: fresh unless a test replays recorded responses
  const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/ocsp-request' }, body: req.der, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`OCSP for ${name}: HTTP ${res.status}`);
  const r = parseResponse(Buffer.from(await res.arrayBuffer()));
  if (r.status !== 0) throw new Error(`OCSP for ${name}: ${r.error}`);
  // the responder: its certificate, issued by this certificate's issuer or one of its ancestors in the same chain
  const responder = r.certs[0];
  if (!responder) throw new Error(`OCSP for ${name}: the response carries no responder certificate`);
  const up = chain.slice(i + 1);
  const signer = up.find((c) => responder.checkIssued(c) && responder.verify(c.publicKey));
  if (!signer) throw new Error(`OCSP for ${name}: the responder certificate does not chain to this certificate's issuer`);
  if (now < new Date(responder.validFrom) || now > new Date(responder.validTo)) throw new Error(`OCSP for ${name}: the responder certificate is not valid now`);
  if (responder.fingerprint256 !== signer.fingerprint256 && !(responder.keyUsage || []).includes(OID.ocspSigning))
    throw new Error(`OCSP for ${name}: the responder certificate is not authorized for OCSP signing`);
  if (r.sigAlg !== OID.ecdsaSha384) throw new Error(`OCSP for ${name}: not signed with ECDSA SHA-384`);
  if (!cryptoVerify('sha384', r.tbs, responder.publicKey, r.signature)) throw new Error(`OCSP for ${name}: the response's signature does not verify`);
  if (!r.nonce || !equalBytes(r.nonce, req.nonce)) throw new Error(`OCSP for ${name}: the response does not repeat this request's nonce`);
  const s = r.single.find((x) => x.alg === OID.sha384 && equalBytes(x.nameHash, req.id.nameHash) && equalBytes(x.keyHash, req.id.keyHash) && equalBytes(x.serial, req.id.serial));
  if (!s) throw new Error(`OCSP for ${name}: the response does not answer for this certificate`);
  if (s.thisUpdate > new Date(+now + 5 * 60000)) throw new Error(`OCSP for ${name}: the response is dated in the future`);
  if (s.nextUpdate && s.nextUpdate < now) throw new Error(`OCSP for ${name}: the response is out of date (next update ${s.nextUpdate.toISOString()})`);
  return { name, serial: toHex(req.id.serial), status: s.status, reason: s.reason || null, revokedAt: s.revokedAt || null, thisUpdate: s.thisUpdate, nextUpdate: s.nextUpdate };
}

// Every certificate of a chain that OCSP covers. kind 'device' skips the leaf. Resolves { ok, results, reason }.
export async function checkChain(chain, { kind = 'rim', ...opt } = {}) {
  const results = [];
  for (let i = kind === 'device' ? 1 : 0; i < chain.length - 1; i++) {
    const r = await checkCert(chain, i, opt);
    results.push(r);
    if (r.status !== 'good') return { ok: false, results, reason: `${r.name} is ${r.status}${r.reason ? ` (${r.reason})` : ''}` };
  }
  return { ok: true, results };
}

// Apply revocation to a verifyGpu / verifySwitch verdict, in place: every chain it carries (the device's attestation chain,
// leaf skipped, and each RIM's signing chain). A revoked or unknown certificate rejects it; a responder that cannot be
// reached or answers wrongly leaves it 'limited' (never 'verified'), saying why. The chains are removed afterwards.
export async function revoke(verdict, opt = {}) {
  const chains = verdict.chains || {};
  delete verdict.chains;
  if (verdict.status !== 'verified') return verdict;
  let n = 0;
  try {
    for (const [what, chain] of Object.entries(chains)) {
      const r = await checkChain(chain, { kind: what === 'device' ? 'device' : 'rim', ...opt });
      n += r.results.length;
      if (!r.ok) { verdict.status = 'rejected'; verdict.omissions = []; verdict.reasons.push(`revoked: ${r.reason} (NVIDIA OCSP, ${what === 'device' ? 'attestation chain' : what})`); return verdict; }
    }
  } catch (e) {
    verdict.status = 'limited';
    verdict.omissions = [`certificate revocation could not be checked: ${e.message}`];
    return verdict;
  }
  verdict.omissions = (verdict.omissions || []).filter((o) => !/revocation/.test(o));
  verdict.reasons.push(`none of the ${n} certificates is revoked: NVIDIA's OCSP responder said good for each, signed, over a fresh nonce`);
  return verdict;
}
