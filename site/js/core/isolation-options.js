// Tenant hardware requirements are independent of the host's implementation.
export function isolationOptions(raw = '') {
  const text = String(raw).trim();
  const envelope = text ? JSON.parse(text) : {};
  if (!envelope || Array.isArray(envelope) || typeof envelope !== 'object') throw new Error('Deployment options must be a JSON object.');
  const iso = ("isolation" in envelope ? envelope.isolation : {});
  if (!iso || Array.isArray(iso) || typeof iso !== 'object') throw new Error('Invalid isolation options.');
  if (Object.keys(iso).some(k => !['require', 'cpuTee', 'gpuTee'].includes(k))) throw new Error('Unrecognized isolation options; cannot safely replace them.');
  for (const k of ['cpuTee', 'gpuTee']) if (iso[k] !== undefined && typeof iso[k] !== 'boolean') throw new Error(`isolation.${k} must be true or false.`);
  const required = iso.require ?? '';
  // 'linux-host-vm': the owner's explicit choice of an Enclave Shield host on Linux, whose operator is not excluded
  // (relay/linuxhost-market.mjs). Read here so such a record can be shown and edited; it is never a TEE.
  if (!['', 'snp-guest-per-app', 'hyperv-partition-per-app', 'linux-host-vm'].includes(required)) throw new Error('Unrecognized legacy isolation backend; cannot safely replace it.');
  return { envelope, required, cpuTee: iso.cpuTee === true || required === 'snp-guest-per-app', gpuTee: iso.gpuTee === true, linuxHost: required === LINUX_HOST_BACKEND };
}
// linuxHost: the owner's explicit choice of an opened Linux Shield host. It is written as the backend's name and nothing
// else: the lane takes only a record that names it, and a TEE requirement on a host with no memory encryption would be
// a contradiction, so the two are never written together.
export function withIsolationRequirements(raw, { cpuTee, gpuTee, linuxHost = false }, cap = 4096) {
  if (typeof cpuTee !== 'boolean' || typeof gpuTee !== 'boolean' || typeof linuxHost !== 'boolean') throw new Error('CPU and GPU requirements must be true or false.');
  if (linuxHost && (cpuTee || gpuTee)) throw new Error('A Linux host has no CPU or GPU TEE; clear those requirements to choose it.');
  const { envelope } = isolationOptions(raw);
  const next = { ...envelope };
  // An explicit portable envelope makes older runners refuse rather than silently ignore the choice.
  next.isolation = linuxHost ? { require: LINUX_HOST_BACKEND } : { cpuTee, gpuTee };
  const text = JSON.stringify(next);
  if (new TextEncoder().encode(text).length > cap) throw new Error(`Deployment options exceed this ledger’s ${cap}-byte limit.`);
  return text;
}
export function hostIsolationBackend(row) {
  return row?.availability?.apps?.isolation || row?.availability?.isolation || '';
}
export const LINUX_HOST_BACKEND = 'linux-host-vm';
// A Linux Shield host is never a default home: no ranking, quote or target list offers one to a deployment that did not
// name the backend. Any linux-host row counts for that exclusion, whatever else it says.
export const linuxHostRow = row => row?.mode === 'linux-host';
// The row of a Linux Shield host the relay holds open to other owners (relay/linuxhost-market.mjs), every part positive:
// its verdict, the per-app evidence rule, and the statement that its operator is not excluded.
export function linuxHostMarketRow(row) {
  return !!row && row.relay !== true && row.tunnel === true && row.mode === 'linux-host' && row.market === LINUX_HOST_BACKEND
    && row.eligible === true && row.appEvidenceRequired === true && row.operatorExcluded === false;
}
export function hostMeetsTeeRequirements(row, { cpuTee, gpuTee, linuxHost = false }) {
  if (linuxHost) return !cpuTee && !gpuTee && linuxHostMarketRow(row);
  if (linuxHostRow(row)) return false;
  // Only the admitted SNP app backend currently supplies confidential CPUs.
  // Neither supported per-app backend currently offers a CC-mode GPU path.
  // Do not promote a masked GPU or a node's unverified marketing flag to a TEE.
  const backend = hostIsolationBackend(row);
  return ['snp-guest-per-app', 'hyperv-partition-per-app'].includes(backend)
    && (!cpuTee || backend === 'snp-guest-per-app') && !gpuTee;
}
// Can the hosts that could claim this deployment take a per-deployment config
// override? key: 'configOverride' (inline) or 'configCidOverride' (pinned).
// The relay's aggregate ANDs the flag over every serving box, and a per-app
// isolation host reports configOverride:false ON PURPOSE: it takes config only
// through the attested release, which delivers it into the guest. With the
// whole fleet on isolation tiers that one deliberate false locks every
// deployment's Config tab (queued ones included), so judge the candidates
// instead, the way the CLI does: the claim-enabled hosts the envelope admits,
// EVERY one of which must take the override. No candidate = false, and the
// caller keeps the aggregate's answer.
export function hostsTakeConfig(rows, raw = '', key = 'configOverride') {
  let iso;
  try { iso = isolationOptions(raw); } catch { return false; }
  const wantsIso = 'isolation' in iso.envelope;
  const hosts = (rows || []).filter(row => row?.availability?.claimEnabled === true && !row.relay)
    .filter(row => iso.linuxHost ? linuxHostMarketRow(row) : !linuxHostRow(row) && (!wantsIso || (iso.required ? hostIsolationBackend(row) === iso.required : hostMeetsTeeRequirements(row, iso))));
  const takes = row => {
    const a = row.availability, viaRelease = !!hostIsolationBackend(row) && a.configOverride !== true;
    return key === 'configCidOverride' ? a.configCidOverride === true || viaRelease : a.configOverride === true || viaRelease;
  };
  return hosts.length > 0 && hosts.every(takes);
}
