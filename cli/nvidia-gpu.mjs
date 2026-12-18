// cli/nvidia-gpu.mjs: an NVIDIA GPU's confidential-computing evidence, verified by the enclave CLI (Node crypto, no
// NVIDIA SDK), on the rules NVIDIA's own local verifier applies (nvtrust guest_tools/gpu_verifiers/local_gpu_verifier):
//   1. the attestation certificate chain ends in NVIDIA's Device Identity CA, pinned by sha256 (cli/roots/nvidia);
//   2. the SPDM GET_MEASUREMENTS request carries the caller's nonce (the response's own nonce is the GPU's);
//   3. the response is signed (ECDSA P-384, SHA-384 over request || response without its signature) by the chain's leaf;
//   4. the driver and VBIOS reference integrity manifests (RIMs: SWID tags with an enveloped XML signature, C14N 1.1,
//      ECDSA P-384) are signed under NVIDIA's CoRIM signing root, pinned by sha256, and name the driver and VBIOS versions
//      the report states;
//   5. every active RIM measurement matches the report's measurement at that index (one of its alternatives).
// NVSwitch (verifySwitch): the same SPDM report and chain rules, against the switch BIOS RIM. A multi-GPU system's links
// (verifyTopology): every GPU's NVLinks end on exactly the switches that attested, and every switch reports exactly the GPUs
// there are (nvtrust ppcie-verifier validate_topology.py, generalized from its fixed 8 GPUs / 4 switches).
// Revocation is checked by cli/nvidia-ocsp.mjs (revoke) on the chains a verdict carries; until then the verdict lists it
// under omissions rather than hiding it.
import { X509Certificate, createHash, verify as cryptoVerify } from 'node:crypto';
import { nvidiaRoots } from './roots.mjs';

const hex = (b) => Buffer.from(b).toString('hex');
const le = (b) => b.reduce((v, x, i) => v + x * 2 ** (8 * i), 0);
const pemCerts = (pem) => String(pem).split(/(?=-----BEGIN CERTIFICATE-----)/).filter((s) => s.includes('BEGIN CERTIFICATE')).map((s) => new X509Certificate(s));
const fp = (c) => c.fingerprint256.replace(/:/g, '').toLowerCase();

// ---- the report: SPDM 1.1 GET_MEASUREMENTS request (37 bytes) then its response
export const REQUEST_LENGTH = 37, SIGNATURE_LENGTH = 96;
export const OPAQUE = { DRIVER_VERSION: 3, GPU_INFO: 4, SKU: 5, VBIOS_VERSION: 6, NVDEC0_STATUS: 11, CHIP_SKU: 15, PROJECT: 17, PROJECT_SKU: 18, FWID: 20 };
export function parseReport(buf) {
  buf = Buffer.from(buf);
  if (buf.length <= REQUEST_LENGTH + 8 + 32 + 2 + SIGNATURE_LENGTH) throw new Error('the attestation report is too short');
  const req = buf.subarray(0, REQUEST_LENGTH), resp = buf.subarray(REQUEST_LENGTH);
  if (req[1] !== 0xe0) throw new Error(`not an SPDM GET_MEASUREMENTS request (code 0x${req[1].toString(16)})`);
  if (resp[1] !== 0x60) throw new Error(`not an SPDM MEASUREMENTS response (code 0x${resp[1].toString(16)})`);
  const blocks = resp[4], recLen = le(resp.subarray(5, 8));
  let i = 8; const rec = resp.subarray(i, i + recLen); i += recLen;
  const nonce = resp.subarray(i, i + 32); i += 32;
  const oLen = le(resp.subarray(i, i + 2)); i += 2;
  const opaqueBytes = resp.subarray(i, i + oLen); i += oLen;
  const signature = resp.subarray(i);
  if (signature.length !== SIGNATURE_LENGTH) throw new Error(`the response's signature is ${signature.length} bytes, not ${SIGNATURE_LENGTH}`);
  const measurements = [];
  for (let j = 0, n = 0; j < rec.length; n++) {
    const index = rec[j], spec = rec[j + 1], size = le(rec.subarray(j + 2, j + 4));
    if (spec !== 1) throw new Error(`measurement block ${index} is not a DMTF measurement`);
    const m = rec.subarray(j + 4, j + 4 + size), vsize = le(m.subarray(1, 3));
    measurements[index - 1] = hex(m.subarray(3, 3 + vsize));
    j += 4 + size;
    if (j > rec.length) throw new Error('a measurement block runs past the record');
  }
  if (measurements.filter(Boolean).length !== blocks) throw new Error(`the record holds ${measurements.filter(Boolean).length} blocks, the response says ${blocks}`);
  const opaque = {};
  for (let j = 0; j + 4 <= opaqueBytes.length;) {
    const type = le(opaqueBytes.subarray(j, j + 2)), size = le(opaqueBytes.subarray(j + 2, j + 4));
    opaque[type] = opaqueBytes.subarray(j + 4, j + 4 + size); j += 4 + size;
  }
  const str = (t) => opaque[t] ? opaque[t].toString('ascii').replace(/\0+$/, '').trim() : null;
  // nvtrust utils.format_vbios_version: the little-endian value's upper half, then two digits of the lower half
  const vb = opaque[OPAQUE.VBIOS_VERSION] ? hex(Buffer.from(opaque[OPAQUE.VBIOS_VERSION]).reverse()) : null;
  const vbios = vb ? (vb.slice(vb.length / 2) + vb.slice(vb.length / 2 - 2, vb.length / 2)).match(/../g).join('.') : null;
  return { request: req, response: resp, requestNonce: req.subarray(4, 36), responseNonce: nonce, measurements, opaque, signature,
    driverVersion: str(OPAQUE.DRIVER_VERSION), vbiosVersion: vbios, project: str(OPAQUE.PROJECT), projectSku: str(OPAQUE.PROJECT_SKU),
    chipSku: str(OPAQUE.CHIP_SKU), nvdec0: opaque[OPAQUE.NVDEC0_STATUS]?.[0] ?? null };
}

// A chain listed leaf first, each certificate signed by the next, ending in the pinned root (or in a certificate the
// pinned root signed). Returns the leaf.
function checkChain(certs, root, what, now) {
  if (!certs.length) throw new Error(`${what}: no certificates`);
  const all = fp(certs[certs.length - 1]) === fp(root) ? certs : [...certs, root];
  for (let k = 0; k < all.length; k++) {
    const c = all[k], issuer = all[k + 1] || c;
    if (now < new Date(c.validFrom) || now > new Date(c.validTo)) throw new Error(`${what}: ${c.subject.split('\n').pop()} is not valid at ${now.toISOString()}`);
    if (!c.checkIssued(issuer) || !c.verify(issuer.publicKey)) throw new Error(`${what}: ${c.subject.split('\n').pop()} is not signed by ${issuer.subject.split('\n').pop()}`);
  }
  if (fp(all[all.length - 1]) !== fp(root)) throw new Error(`${what}: the chain does not end in the pinned root`);
  return all[0];
}

// ---- RIMs: a canonicalizer for the XML subset NVIDIA's SWID tags use (elements, attributes, namespace declarations,
// whitespace and base64 text; no comments, CDATA, processing instructions past the declaration, or DTD). Anything else
// is refused rather than canonicalized approximately: a wrong canonical form can only fail a signature, never pass one.
function parseXml(src) {
  src = src.replace(/\r\n?/g, '\n');
  let i = 0; const root = { children: [] }, stack = [root];
  const ent = (s) => s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, e) => e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : e === 'apos' ? "'"
    : String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
  if (src.startsWith('﻿')) i = 1;
  if (src.startsWith('<?xml', i)) i = src.indexOf('?>', i) + 2;
  while (i < src.length) {
    if (src[i] !== '<') { const j = src.indexOf('<', i); const t = src.slice(i, j < 0 ? src.length : j); stack[stack.length - 1].children.push(ent(t)); i = j < 0 ? src.length : j; continue; }
    if (src.startsWith('<!', i) || src.startsWith('<?', i)) throw new Error('RIM: comments, CDATA, DTDs and processing instructions are not supported');
    if (src[i + 1] === '/') { const j = src.indexOf('>', i); const name = src.slice(i + 2, j).trim(); const el = stack.pop(); if (el.name !== name) throw new Error(`RIM: </${name}> closes <${el.name}>`); i = j + 1; continue; }
    const m = /^<([A-Za-z_][\w.:-]*)/.exec(src.slice(i, i + 200)); if (!m) throw new Error('RIM: malformed tag');
    const el = { name: m[1], attrs: [], children: [] }; i += m[0].length;
    for (;;) {
      while (/\s/.test(src[i])) i++;
      if (src[i] === '/' && src[i + 1] === '>') { i += 2; stack[stack.length - 1].children.push(el); break; }
      if (src[i] === '>') { i++; stack[stack.length - 1].children.push(el); stack.push(el); break; }
      const a = /^([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/.exec(src.slice(i)); if (!a) throw new Error(`RIM: malformed attribute in <${el.name}>`);
      el.attrs.push([a[1], ent(a[3] ?? a[4])]); i += a[0].length;
    }
  }
  if (stack.length !== 1) throw new Error('RIM: unclosed elements');
  const els = root.children.filter((c) => typeof c !== 'string');
  if (els.length !== 1 || root.children.some((c) => typeof c === 'string' && c.trim())) throw new Error('RIM: not one document element');
  return els[0];
}
const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;').replace(/\r/g, '&#xD;');
const escText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const nsDecls = (el) => new Map(el.attrs.filter(([n]) => n === 'xmlns' || n.startsWith('xmlns:')).map(([n, v]) => [n === 'xmlns' ? '' : n.slice(6), v]));
// Inclusive C14N 1.1 of `el` (no comments). inScope: the namespaces declared on its ancestors; rendered: what the nearest
// output ancestor rendered (an empty map at the apex, so the apex renders every namespace in scope). skip: elements to omit
// (the enveloped signature).
function c14n(el, inScope = new Map(), rendered = new Map(), skip = null) {
  if (el.attrs.some(([n]) => n.startsWith('xml:'))) throw new Error('RIM: xml:* attributes are not supported');
  const scope = new Map([...inScope, ...nsDecls(el)]);
  const ns = [...scope].filter(([p, u]) => rendered.get(p) !== u && !(p === '' && u === '' && !rendered.get('')))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const uriOf = (q) => { const k = q.indexOf(':'); if (k < 0) return ''; const u = scope.get(q.slice(0, k)); if (u === undefined) throw new Error(`RIM: undeclared prefix in ${q}`); return u; };
  const local = (q) => q.slice(q.indexOf(':') + 1);
  const attrs = el.attrs.filter(([n]) => n !== 'xmlns' && !n.startsWith('xmlns:'))
    .sort(([a], [b]) => { const ua = uriOf(a), ub = uriOf(b); return ua !== ub ? (ua < ub ? -1 : 1) : (local(a) < local(b) ? -1 : local(a) > local(b) ? 1 : 0); });
  let out = '<' + el.name + ns.map(([p, u]) => ` ${p ? 'xmlns:' + p : 'xmlns'}="${escAttr(u)}"`).join('') + attrs.map(([n, v]) => ` ${n}="${escAttr(v)}"`).join('') + '>';
  const next = new Map([...rendered, ...ns]);
  for (const c of el.children) {
    if (typeof c === 'string') out += escText(c);
    else if (c !== skip) out += c14n(c, scope, next, skip);
  }
  return out + '</' + el.name + '>';
}
const find = (el, local, path = []) => {
  if (el.name === local || el.name.endsWith(':' + local)) return { el, path };
  for (const c of el.children) if (typeof c !== 'string') { const r = find(c, local, [...path, el]); if (r) return r; }
  return null;
};
const textOf = (el) => el.children.filter((c) => typeof c === 'string').join('').replace(/\s+/g, '');
const attr = (el, local) => (el.attrs.find(([n]) => n === local || n.endsWith(':' + local)) || [])[1];
const scopeOf = (path) => path.reduce((m, e) => new Map([...m, ...nsDecls(e)]), new Map());

export function verifyRim(xml, { now = new Date(), root = nvidiaRoots().corim } = {}) {
  const doc = parseXml(xml);
  const sig = find(doc, 'Signature'); if (!sig) throw new Error('RIM: no signature');
  if (!doc.children.includes(sig.el)) throw new Error('RIM: the signature is not a child of the document element');
  const si = find(sig.el, 'SignedInfo'), ref = find(sig.el, 'Reference');
  const alg = (local) => attr(find(si.el, local).el, 'Algorithm');
  if (alg('CanonicalizationMethod') !== 'http://www.w3.org/2006/12/xml-c14n11') throw new Error('RIM: not C14N 1.1');
  if (alg('SignatureMethod') !== 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384') throw new Error('RIM: not ECDSA with SHA-384');
  if (attr(find(ref.el, 'DigestMethod').el, 'Algorithm') !== 'http://www.w3.org/2001/04/xmldsig-more#sha384') throw new Error('RIM: not a SHA-384 digest');
  if (attr(ref.el, 'URI') !== '') throw new Error('RIM: the signature does not cover the whole document');
  const transforms = find(ref.el, 'Transforms').el.children.filter((c) => typeof c !== 'string').map((t) => attr(t, 'Algorithm'));
  if (transforms.join(' ') !== 'http://www.w3.org/2000/09/xmldsig#enveloped-signature http://www.w3.org/2006/12/xml-c14n11') throw new Error('RIM: unexpected transforms');
  const digest = createHash('sha384').update(c14n(doc, new Map(), new Map(), sig.el)).digest('base64');
  if (digest !== textOf(find(ref.el, 'DigestValue').el)) throw new Error('RIM: the document digest does not match its signature');
  const certs = [];
  (function walk(e) { for (const c of e.children) if (typeof c !== 'string') { if (/(^|:)X509Certificate$/.test(c.name)) certs.push(new X509Certificate(Buffer.from(textOf(c), 'base64'))); else walk(c); } })(find(sig.el, 'KeyInfo').el);
  const leaf = checkChain(certs, root, 'RIM signing chain', now);
  // the apex renders every namespace in scope there: the document element's and the Signature's own
  const signedInfo = c14n(si.el, scopeOf([doc, ...si.path]), new Map());
  if (!cryptoVerify('sha384', Buffer.from(signedInfo), { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(textOf(find(sig.el, 'SignatureValue').el), 'base64')))
    throw new Error('RIM: the signature does not verify');
  const meta = find(doc, 'Meta').el;
  const golden = {};
  (function walk(e) {
    for (const c of e.children) if (typeof c !== 'string') {
      if (/(^|:)Resource$/.test(c.name) && attr(c, 'type') === 'Measurement') {
        const index = Number(attr(c, 'index')), n = Number(attr(c, 'alternatives'));
        if (index in golden) throw new Error(`RIM: two measurements at index ${index}`);
        golden[index] = { active: attr(c, 'active') === 'True', size: Number(attr(c, 'size')), values: Array.from({ length: n }, (_, k) => String(attr(c, 'Hash' + k)).toLowerCase()) };
      } else walk(c);
    }
  })(doc);
  const chain = fp(certs[certs.length - 1]) === fp(root) ? certs : [...certs, root];
  return { product: attr(meta, 'product'), version: String(attr(meta, 'colloquialVersion') || '').toLowerCase(), signer: leaf.subject.split('\n').pop(), golden, chain };
}

export const RIM_SERVICE = 'https://rim.attestation.nvidia.com/v1/rim/';
export const rimIds = (p, chip = 'GH100') => ({
  driver: chip === 'GH100' ? `NV_GPU_DRIVER_GH100_${p.driverVersion}` : `NV_GPU_CC_DRIVER_${chip}_${p.driverVersion}`,
  vbios: `NV_GPU_VBIOS_${String(p.project).toUpperCase()}_${String(p.projectSku).toUpperCase()}_${String(p.chipSku).toUpperCase()}_${String(p.vbiosVersion).replace(/\./g, '').toUpperCase()}`,
});

// evidence: { report: hex|Buffer, certChain: PEM }, nonce: Buffer(32), rims: { driver: xml, vbios: xml } (fetched by the caller)
export function verifyGpu({ report, certChain, nonce, rims = {}, now = new Date() }) {
  const reasons = [], omissions = ['certificate revocation (NVIDIA OCSP) is not checked'], chains = {};
  // chains: the certificates behind the verdict, for the revocation check (cli/nvidia-ocsp.mjs revoke), not for display
  const out = (status, why) => ({ status, reasons: why ? [...reasons, why] : reasons, omissions: status === 'rejected' ? [] : omissions, claims, chains });
  let claims = null;
  try {
    const roots = nvidiaRoots();
    const p = parseReport(Buffer.isBuffer(report) ? report : Buffer.from(String(report), 'hex'));
    claims = { driverVersion: p.driverVersion, vbiosVersion: p.vbiosVersion, project: p.project, projectSku: p.projectSku, chipSku: p.chipSku,
      measurements: p.measurements.filter(Boolean).length };
    const certs = pemCerts(certChain);
    const leaf = checkChain(certs, roots.device, 'GPU attestation chain', now);
    chains.device = fp(certs[certs.length - 1]) === fp(roots.device) ? certs : [...certs, roots.device];
    claims.device = leaf.subject.split('\n').pop();
    reasons.push(`attestation chain verified to NVIDIA Device Identity CA (pinned sha256 ${fp(roots.device).slice(0, 16)}…): ${claims.device}`);
    if (!nonce || !p.requestNonce.equals(Buffer.from(nonce))) return out('rejected', 'the report does not answer this nonce');
    reasons.push('the SPDM request carries this nonce');
    if (!cryptoVerify('sha384', Buffer.concat([p.request, p.response.subarray(0, p.response.length - SIGNATURE_LENGTH)]), { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, p.signature))
      return out('rejected', "the report's signature does not verify against the chain's leaf");
    reasons.push(`the SPDM measurements response is signed by that key (ECDSA P-384): ${claims.measurements} measurements, driver ${p.driverVersion}, VBIOS ${p.vbiosVersion}`);
    if (!rims.driver || !rims.vbios) return out('rejected', 'no reference measurements (driver and VBIOS RIMs) to compare against');
    const d = verifyRim(rims.driver, { now, root: roots.corim }), v = verifyRim(rims.vbios, { now, root: roots.corim });
    chains.driverRim = d.chain; chains.vbiosRim = v.chain;
    reasons.push(`driver RIM ${d.version} and VBIOS RIM ${v.version} are signed under NVIDIA's CoRIM root (pinned sha256 ${fp(roots.corim).slice(0, 16)}…)`);
    if (d.version !== String(p.driverVersion).toLowerCase()) return out('rejected', `the driver RIM is for ${d.version}, the GPU runs ${p.driverVersion}`);
    if (v.version !== String(p.vbiosVersion).toLowerCase()) return out('rejected', `the VBIOS RIM is for ${v.version}, the GPU runs ${p.vbiosVersion}`);
    const golden = {};
    for (const [src, rim] of [['driver', d], ['vbios', v]])
      for (const [k, g] of Object.entries(rim.golden)) if (g.active) { if (k in golden) return out('rejected', `the driver and VBIOS RIMs both claim measurement ${k}`); golden[k] = { ...g, src }; }
    const bad = Object.entries(golden).filter(([k, g]) => !g.values.some((x) => x === p.measurements[k] && g.size === (p.measurements[k] || '').length / 2));
    if (bad.length) return out('rejected', `measurements differ from NVIDIA's reference at ${bad.map(([k, g]) => `${k} (${g.src})`).join(', ')}`);
    reasons.push(`all ${Object.keys(golden).length} reference measurements match the GPU's runtime measurements`);
    return out('verified');
  } catch (e) { return out('rejected', e.message); }
}

// ---- NVSwitch and the links between devices
const pdiList = (b, max = Infinity) => { const out = []; for (let i = 0; b && i + 8 <= b.length && out.length < max; i += 8) out.push(b.subarray(i, i + 8).toString('hex')); return out; };
const ZERO_PDI = '0000000000000000';
// the switches a GPU's NVLinks end on (OPAQUE_FIELD_ID_SWITCH_PDI, one entry per link; zero = a disabled link)
export const gpuSwitchPdis = (p) => [...new Set(pdiList(p.opaque[22]).filter((x) => x !== ZERO_PDI))];
// a switch's own PDI (OPAQUE_FIELD_ID_DEVICE_PDI, which it states byte-reversed relative to the GPUs' lists) and the GPUs
// on its ports (OPAQUE_FIELD_ID_SWITCH_GPU_PDIS: eight PDIs, then the port map)
export function switchIdentity(p) {
  const own = p.opaque[22] ? Buffer.from(p.opaque[22]).reverse().toString('hex') : null;
  return { pdi: own, gpuPdis: [...new Set(pdiList(p.opaque[26], 8).filter((x) => x !== ZERO_PDI))],
    bios: p.opaque[OPAQUE.VBIOS_VERSION] ? p.opaque[OPAQUE.VBIOS_VERSION].toString('latin1').replace(/\0+$/, '').trim() : null };
}
// nv-attestation-sdk src/switch/evidence.cpp: LS10 (the Hopper-generation NVSwitch) states no project fields; its RIM is named from fixed ones
export const SWITCH_ARCH = { LS10: { project: '5612', projectSku: '0002', chipSku: '890' } };
export const switchRimId = (p, arch = 'LS10') => { const a = SWITCH_ARCH[arch]; const v = switchIdentity(p).bios;
  return a && v ? `NV_SWITCH_BIOS_${a.project}_${a.projectSku}_${a.chipSku}_${v.replace(/\./g, '').toUpperCase()}` : null; };

export function verifySwitch({ report, certChain, nonce, rims = {}, now = new Date() }) {
  const reasons = [], omissions = ['certificate revocation (NVIDIA OCSP) is not checked'], chains = {};
  let claims = null;
  const out = (status, why) => ({ status, reasons: why ? [...reasons, why] : reasons, omissions: status === 'rejected' ? [] : omissions, claims, chains });
  try {
    const roots = nvidiaRoots();
    const p = parseReport(Buffer.isBuffer(report) ? report : Buffer.from(String(report), 'hex'));
    const id = switchIdentity(p);
    claims = { bios: id.bios, pdi: id.pdi, gpuPdis: id.gpuPdis, measurements: p.measurements.filter(Boolean).length };
    const certs = pemCerts(certChain);
    const leaf = checkChain(certs, roots.device, 'NVSwitch attestation chain', now);
    chains.device = fp(certs[certs.length - 1]) === fp(roots.device) ? certs : [...certs, roots.device];
    claims.device = leaf.subject.split('\n').pop();
    reasons.push(`attestation chain verified to NVIDIA Device Identity CA: ${claims.device}`);
    if (!nonce || !p.requestNonce.equals(Buffer.from(nonce))) return out('rejected', 'the report does not answer this nonce');
    reasons.push('the SPDM request carries this nonce');
    if (!cryptoVerify('sha384', Buffer.concat([p.request, p.response.subarray(0, p.response.length - SIGNATURE_LENGTH)]), { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, p.signature))
      return out('rejected', "the report's signature does not verify against the chain's leaf");
    reasons.push(`the SPDM measurements response is signed by that key: ${claims.measurements} measurements, BIOS ${id.bios}, PDI ${id.pdi}, ${id.gpuPdis.length} GPUs on its ports`);
    if (!rims.bios) return out('rejected', 'no reference measurements (switch BIOS RIM) to compare against');
    const b = verifyRim(rims.bios, { now, root: roots.corim });
    chains.biosRim = b.chain;
    reasons.push(`switch BIOS RIM ${b.version} is signed under NVIDIA's CoRIM root`);
    if (b.version !== String(id.bios).toLowerCase()) return out('rejected', `the BIOS RIM is for ${b.version}, the switch runs ${id.bios}`);
    const golden = Object.entries(b.golden).filter(([, g]) => g.active);
    const bad = golden.filter(([k, g]) => !g.values.some((x) => x === p.measurements[k] && g.size === (p.measurements[k] || '').length / 2));
    if (bad.length) return out('rejected', `measurements differ from NVIDIA's reference at ${bad.map(([k]) => k).join(', ')}`);
    reasons.push(`all ${golden.length} reference measurements match the switch's runtime measurements`);
    return out('verified');
  } catch (e) { return out('rejected', e.message); }
}

// The fabric between them. gpus: parsed GPU reports; switches: parsed switch reports (each already verified on its own).
export function verifyTopology({ gpus, switches }) {
  const reasons = [];
  const fail = (why) => ({ status: 'rejected', reasons: [...reasons, why] });
  if (!gpus.length) return fail('no GPUs');
  const sw = switches.map((p) => switchIdentity(p));
  const swPdis = new Set(sw.map((x) => x.pdi));
  if (swPdis.size !== sw.length || sw.some((x) => !x.pdi)) return fail('the switches do not each state a distinct PDI');
  const linked = gpus.map(gpuSwitchPdis);
  if (!switches.length) {
    if (linked.some((l) => l.length)) return fail(`the GPUs report NVLinks to ${new Set(linked.flat()).size} NVSwitches, but no switch attested`);
    reasons.push('no NVSwitch: the GPUs report no switch links');
    return { status: 'verified', reasons };
  }
  for (const [i, l] of linked.entries()) {
    const unknown = l.filter((x) => !swPdis.has(x));
    if (unknown.length) return fail(`GPU ${i + 1} has NVLinks to switches that did not attest: ${unknown.join(', ')}`);
    if (l.length !== swPdis.size) return fail(`GPU ${i + 1} reaches ${l.length} of the ${swPdis.size} attested switches`);
  }
  reasons.push(`every GPU's NVLinks end on the ${swPdis.size} attested NVSwitches, and on no other`);
  const gpuSet = new Set(sw.flatMap((x) => x.gpuPdis));
  for (const [i, x] of sw.entries()) if (x.gpuPdis.length !== gpus.length) return fail(`switch ${i + 1} (${x.pdi}) reports ${x.gpuPdis.length} GPUs, ${gpus.length} attested`);
  if (gpuSet.size !== gpus.length) return fail(`the switches report ${gpuSet.size} distinct GPUs between them, ${gpus.length} attested`);
  reasons.push(`every NVSwitch reports the same ${gpus.length} GPUs on its ports`);
  return { status: 'verified', reasons };
}

// ---- NVLink bridges: GPUs linked to each other directly, with no NVSwitch between them.
// A bridge is passive (it has no identity or key to attest), and NVIDIA's evidence does not bind a GPU to its bridge peer:
// the opaque field that might (OPAQUE_FIELD_ID_GPU_LINK_CONN, 32) has no published format, no NVIDIA verifier interprets it,
// and none of NVIDIA's published samples carries it. So what is checked is everything short of that: each card's active
// NVLinks as its host driver states them (NVML), held to the rule that both ends of every bridge are cards that attested
// over this nonce, that they agree about the link from both sides, and that no link leads anywhere else. Such a link is
// 'limited', never 'verified': its existence is the host's statement, not hardware evidence.
// cards: [{ uuid, pci, links: [{ link, peer, type }], attested: bool, opaque32?: hex }], type 0 = GPU, 2 = NVSwitch.
export function verifyBridges(cards) {
  const reasons = [];
  const fail = (why) => ({ status: 'rejected', reasons: [...reasons, why], pairs: [] });
  const norm = (b) => String(b || '').toLowerCase().replace(/^0000(?=[0-9a-f]{4}:)/, '');
  const byPci = new Map(cards.filter((c) => c.pci).map((c) => [norm(c.pci), c]));
  const count = new Map();   // "a|b" -> links a states toward b
  for (const c of cards) for (const l of c.links || []) {
    if (l.type === 2) continue;   // an NVSwitch port: the switch fabric check covers it
    if (l.type !== 0) return fail(`${c.uuid} has NVLink ${l.link} to a device of unknown type (${l.peer})`);
    const peer = byPci.get(norm(l.peer));
    if (!peer) return fail(`${c.uuid} has NVLink ${l.link} to ${l.peer}, which is not one of the cards serving this mode`);
    if (peer === c) return fail(`${c.uuid} states an NVLink to itself`);
    const k = `${c.uuid}|${peer.uuid}`; count.set(k, (count.get(k) || 0) + 1);
  }
  if (!count.size) return { status: 'none', reasons: ['no NVLink bridges: no card states a direct link to another'], pairs: [] };
  const pairs = [];
  for (const [k, n] of count) {
    const [a, b] = k.split('|');
    const back = count.get(`${b}|${a}`) || 0;
    if (back !== n) return fail(`${a} states ${n} NVLinks to ${b}, which states ${back} back`);
    if (a < b) pairs.push({ a, b, links: n });
  }
  reasons.push(`${pairs.length} bridged pair${pairs.length === 1 ? '' : 's'}: ${pairs.map((p) => `${p.links} link${p.links === 1 ? '' : 's'}`).join(', ')}, the same count stated from both ends, none leading outside these cards`);
  const unattested = [...new Set(pairs.flatMap((p) => [p.a, p.b]))].filter((u) => !cards.find((c) => c.uuid === u)?.attested);
  if (unattested.length) return fail(`a bridge ends on a card that did not attest: ${unattested.join(', ')}`);
  reasons.push('both ends of every bridge attested over this nonce');
  const raw = cards.filter((c) => c.opaque32).map((c) => `${c.uuid}: ${c.opaque32}`);
  if (raw.length) reasons.push(`GPU_LINK_CONN as the cards report it (not interpreted: NVIDIA publishes no format): ${raw.join('; ')}`);
  reasons.push("the bridge itself is not attested: it has no identity, and NVIDIA's evidence does not bind a GPU to its bridge peer, so the link map is the host driver's statement");
  return { status: 'limited', reasons, pairs };
}
