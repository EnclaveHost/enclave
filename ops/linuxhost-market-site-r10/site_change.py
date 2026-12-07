"""The site's side of the Linux Shield tenant lane (relay/linuxhost-market.mjs), as exact replacements. Applied to main's
site and, by backport.py, to the r9 site source; each anchor must match exactly once in the tree it is applied to.

python3 -I site_change.py ENCLAVE_DIR
"""
import sys

FILES = {
'site/js/core/isolation-options.js': [
    ("  return { envelope, required, cpuTee: iso.cpuTee === true || required === 'snp-guest-per-app', gpuTee: iso.gpuTee === true };\n}\nexport function withIsolationRequirements(raw, { cpuTee, gpuTee }, cap = 4096) {\n  if (typeof cpuTee !== 'boolean' || typeof gpuTee !== 'boolean') throw new Error('CPU and GPU requirements must be true or false.');\n",
     "  return { envelope, required, cpuTee: iso.cpuTee === true || required === 'snp-guest-per-app', gpuTee: iso.gpuTee === true, linuxHost: required === LINUX_HOST_BACKEND };\n}\n"
     "// linuxHost: the owner's explicit choice of an opened Linux Shield host. It is written as the backend's name and nothing\n// else: the lane takes only a record that names it, and a TEE requirement on a host with no memory encryption would be\n// a contradiction, so the two are never written together.\n"
     "export function withIsolationRequirements(raw, { cpuTee, gpuTee, linuxHost = false }, cap = 4096) {\n  if (typeof cpuTee !== 'boolean' || typeof gpuTee !== 'boolean' || typeof linuxHost !== 'boolean') throw new Error('CPU and GPU requirements must be true or false.');\n  if (linuxHost && (cpuTee || gpuTee)) throw new Error('A Linux host has no CPU or GPU TEE; clear those requirements to choose it.');\n"),
    ("  next.isolation = { cpuTee, gpuTee };\n", "  next.isolation = linuxHost ? { require: LINUX_HOST_BACKEND } : { cpuTee, gpuTee };\n"),
    ("export function hostMeetsTeeRequirements(row, { cpuTee, gpuTee }) {\n",
     "export const LINUX_HOST_BACKEND = 'linux-host-vm';\n"
     "// A Linux Shield host is never a default home: no ranking, quote or target list offers one to a deployment that did not\n// name the backend. Any linux-host row counts for that exclusion, whatever else it says.\n"
     "export const linuxHostRow = row => row?.mode === 'linux-host';\n"
     "// The row of a Linux Shield host the relay holds open to other owners (relay/linuxhost-market.mjs), every part positive:\n// its verdict, the per-app evidence rule, and the statement that its operator is not excluded.\n"
     "export function linuxHostMarketRow(row) {\n  return !!row && row.relay !== true && row.tunnel === true && row.mode === 'linux-host' && row.market === LINUX_HOST_BACKEND\n    && row.eligible === true && row.appEvidenceRequired === true && row.operatorExcluded === false;\n}\n"
     "export function hostMeetsTeeRequirements(row, { cpuTee, gpuTee, linuxHost = false }) {\n  if (linuxHost) return !cpuTee && !gpuTee && linuxHostMarketRow(row);\n  if (linuxHostRow(row)) return false;\n"),
    ("    .filter(row => !wantsIso || (iso.required ? hostIsolationBackend(row) === iso.required : hostMeetsTeeRequirements(row, iso)));\n",
     "    .filter(row => iso.linuxHost ? linuxHostMarketRow(row) : !linuxHostRow(row) && (!wantsIso || (iso.required ? hostIsolationBackend(row) === iso.required : hostMeetsTeeRequirements(row, iso))));\n"),
],
'site/js/core/pricing.js': [
    ("/* ============================================================\n   Pricing + share math. The deploy page has exactly TWO dials:\n",
     "import { LINUX_HOST_BACKEND, linuxHostRow, linuxHostMarketRow } from \"./isolation-options.js\";\n/* ============================================================\n   Pricing + share math. The deploy page has exactly TWO dials:\n"),
    ("export function appHostVisible(row, nowSec){\n  if (!row || row.relay === true || row.ownerOnly === true) return false;\n",
     "export function appHostVisible(row, nowSec){\n  // an opened Linux Shield host keeps ownerOnly on its row (the edge rule rests on it) and is for sale to the deployments\n  // that name it; its pill says what it is (pool-badges.js)\n  if (!row || row.relay === true || (row.ownerOnly === true && !linuxHostMarketRow(row))) return false;\n  if (linuxHostRow(row) && !linuxHostMarketRow(row)) return false;\n"),
    ("export function rankEnclavesFor(v, rows){\n  const claiming = (rows || []).filter((e) => e && e.availability && computeEligibleOf(e) && (e.serving != null\n",
     "export function rankEnclavesFor(v, rows){\n  const claiming = forIsolation(v, rows).filter((e) => e && e.availability && computeEligibleOf(e) && (e.serving != null\n"),
    ("export function pickEnclaveFor(v, rows){\n  const claiming = (rows || []).filter((e) => e && e.availability && computeEligibleOf(e)\n",
     "export function pickEnclaveFor(v, rows){\n  const claiming = forIsolation(v, rows).filter((e) => e && e.availability && computeEligibleOf(e)\n"),
    ("  const others = (rows || []).filter((e) => e && e.availability && computeEligibleOf(e)\n    && String((e.id) || \"\").toLowerCase() !== cur\n",
     "  const others = forIsolation(v, rows).filter((e) => e && e.availability && computeEligibleOf(e)\n    && String((e.id) || \"\").toLowerCase() !== cur\n"),
    ("export const CONFIDENTIAL_CPU = new Set([\"amd-sev-snp\", \"intel-tdx\"]);\n",
     "export const CONFIDENTIAL_CPU = new Set([\"amd-sev-snp\", \"intel-tdx\"]);\n"
     "// The rows a deployment may be ranked, quoted or targeted on. An opened Linux Shield host takes only a record that names\n// its backend (v.isolationRequire, the record's isolation.require), and such a record goes nowhere else; every other\n// deployment never sees a Linux host, whatever its price. The relay's /route and placement hold the same rule.\n"
     "function forIsolation(v, rows){\n  const lane = !!v && v.isolationRequire === LINUX_HOST_BACKEND;\n  return (rows || []).filter((e) => lane ? linuxHostMarketRow(e) : !linuxHostRow(e));\n}\n"),
],
'site/js/core/resource-plan.js': [
    ("  const eligible = rankEnclavesFor(effective, rows);\n", "  const eligible = rankEnclavesFor({ ...effective, isolationRequire: isolation.required }, rows);\n"),
    ("    const reason = !known ? 'Capacity report unavailable' : (isolation.cpuTee || isolation.gpuTee) && !hostMeetsTeeRequirements(row, isolation)\n",
     "    const reason = isolation.linuxHost !== linuxHostRow(row) ? (isolation.linuxHost ? 'This deployment chose a Linux host' : 'Takes only deployments that choose a Linux host')\n      : !known ? 'Capacity report unavailable' : (isolation.cpuTee || isolation.gpuTee || isolation.linuxHost) && !hostMeetsTeeRequirements(row, isolation)\n"),
    ("import { hostMeetsTeeRequirements, isolationOptions } from './isolation-options.js';\n", "import { hostMeetsTeeRequirements, isolationOptions, linuxHostRow } from './isolation-options.js';\n"),
],
'site/components/deployments/deployments.js': [
    ("    const targets = moveTargetsFor({ ...spec, depGpuOptional: depSoftGpu, gpuMilli: Number(d.gpuMilli) || 0 }, fleet, currentRunner);\n",
     "    // the hosts any deployment may go to, then the opened Linux hosts, which are offered only under the Linux choice below\n"
     "    const mvSpec = { ...spec, depGpuOptional: depSoftGpu, gpuMilli: Number(d.gpuMilli) || 0 };\n"
     "    const targets = [...moveTargetsFor(mvSpec, fleet, currentRunner), ...moveTargetsFor({ ...mvSpec, isolationRequire: \"linux-host-vm\" }, fleet, currentRunner)];\n"),
    ("      + '<label><input type=\"checkbox\" class=\"mv-tee-gpu\"' + (isolation.gpuTee ? ' checked' : '') + '> Require TEE GPU</label>'\n      + '</fieldset>'\n",
     "      + '<label><input type=\"checkbox\" class=\"mv-tee-gpu\"' + (isolation.gpuTee ? ' checked' : '') + '> Require TEE GPU</label>'\n"
     "      + '<label><input type=\"checkbox\" class=\"mv-linux-host\"' + (isolation.linuxHost ? ' checked' : '') + '> Run on a Linux host (operator not excluded)</label>'\n      + '</fieldset>'\n"
     "      + '<p class=\"enc-pin-help\">A Linux host is Enclave Shield on Linux: the relay verifies its measured boot and each app’s launch, but it has no memory encryption, so the machine’s operator can read what runs there. It is used only when you choose it here, and only an app version that lists a Linux host launch can run on one; any other waits.</p>'\n"),
    ("    const cpu = box.querySelector(\".mv-tee-cpu\"), gpu = box.querySelector(\".mv-tee-gpu\");\n", "    const cpu = box.querySelector(\".mv-tee-cpu\"), gpu = box.querySelector(\".mv-tee-gpu\"), lin = box.querySelector(\".mv-linux-host\");\n"),
    ("      const choice = { cpuTee: cpu.checked, gpuTee: gpu.checked };\n",
     "      // a Linux host has no TEE to require: the choice clears both and holds them off\n"
     "      if (lin.checked) cpu.checked = gpu.checked = false;\n      cpu.disabled = gpu.disabled = lin.checked;\n"
     "      const choice = { cpuTee: cpu.checked, gpuTee: gpu.checked, linuxHost: lin.checked };\n"),
    ("      sel.innerHTML = '<option value=\"\">Auto — cheapest eligible host</option>'\n", "      sel.innerHTML = '<option value=\"\">' + (lin.checked ? 'Auto — any open Linux host' : 'Auto — cheapest eligible host') + '</option>'\n"),
    ("      notice.textContent = eligible.length ? '' : gpu.checked\n", "      notice.textContent = eligible.length ? '' : lin.checked ? 'No Linux host is open to deployments right now. This choice will keep the app queued.' : gpu.checked\n"),
    ("    gpu.addEventListener(\"change\", () => { syncRequirements(); syncUpg(); });\n", "    gpu.addEventListener(\"change\", () => { syncRequirements(); syncUpg(); });\n    lin.addEventListener(\"change\", () => { syncRequirements(); syncUpg(); });\n"),
    ("    const hostId = target ? String(placementTarget?.row?.id || '').toLowerCase() : '';\n    const allowFallback = !target || box.querySelector('.mv-fallback')?.checked !== false;\n    if (box._placementTargets && target && !/^0x[0-9a-f]{64}$/.test(hostId)) {\n",
     "    // An opened Linux host claims the record by its own ledger pass once the record names its backend: the relay neither\n    // places nor hints it, so that choice saves no pin and sends no hint. The host picked there only keeps a lease it holds.\n"
     "    const lane = choice?.linuxHost === true;\n"
     "    const hostId = target && !lane ? String(placementTarget?.row?.id || '').toLowerCase() : '';\n    const allowFallback = lane || !target || box.querySelector('.mv-fallback')?.checked !== false;\n    if (box._placementTargets && target && !lane && !/^0x[0-9a-f]{64}$/.test(hostId)) {\n"),
    ("      if (i % 4 === 0){\n        try {\n          const h = await Enclave.claimHint(id, target, { strategy: target ? \"preferred\" : \"cheapest\" });\n",
     "      if (i % 4 === 0 && !lane){\n        try {\n          const h = await Enclave.claimHint(id, target, { strategy: target ? \"preferred\" : \"cheapest\" });\n"),
    ("      paintLine(s, \"dimln\", \"    the app remains queued. It still needs an eligible host with capacity and funding or free hosting.\");\n",
     "      paintLine(s, \"dimln\", lane ? \"    the app remains queued for a Linux host, which claims on its own pass and may take a few minutes. It needs an open Linux host with a free slot, a version that lists a Linux host launch, and funding.\"\n        : \"    the app remains queued. It still needs an eligible host with capacity and funding or free hosting.\");\n"),
],
}

def patch(root, files=FILES):
    for name, patches in files.items():
        path = root.rstrip('/') + '/' + name
        s = open(path, encoding='utf-8').read()
        for old, _ in patches:
            if s.count(old) != 1:
                raise SystemExit('anchor not found exactly once in %s: %r' % (name, old[:80]))
        for old, new in patches:
            if s.count(old) != 1:
                raise SystemExit('anchor lost in %s: %r' % (name, old[:80]))
            s = s.replace(old, new)
        open(path, 'w', encoding='utf-8').write(s)

if __name__ == '__main__':
    patch(sys.argv[1])
