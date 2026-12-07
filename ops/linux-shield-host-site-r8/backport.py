"""Backport of main 7a3a22a8d (the host list shows an owner-only Enclave Shield host on Linux as it shows one on
Windows) onto the r7 site source:

- site/js/core/pricing.js: the owner-only inventory takes both Shield attach modes, "hv-node" and "linux-host".
- site/js/core/protection.js: what a Shield host on Linux protects.
- site/js/core/verify.js: the tier's name, and why this page cannot challenge such a host yet.

python3 -I backport.py SOURCE_ENCLAVE_DIR

The texts are main's. No style sheet changes. Each anchor must match exactly once.
"""
import sys

FILES = {
'site/js/core/pricing.js': [
    ("""// Display-only inventory of owner-authorized work. This never grants marketplace
// eligibility or adds capacity to pricing/placement. Leases come from the relay.
export function ownerHostedDeploymentCount(row, nowSec){
  if (!row || row.relay === true || row.mode !== "hv-node" || row.ownerOnly !== true""",
     """// Display-only inventory of owner-authorized work. This never grants marketplace
// eligibility or adds capacity to pricing/placement. Leases come from the relay.
// Enclave Shield is one tier on two platforms: a Windows host attaches as "hv-node" and a Linux host as
// "linux-host" (relay/tunnel.js), and the relay holds both to the same owner-only rule, so both are listed here.
export const OWNER_HOST_MODES = Object.freeze(["hv-node", "linux-host"]);
export function ownerHostedDeploymentCount(row, nowSec){
  if (!row || row.relay === true || !OWNER_HOST_MODES.includes(row.mode) || row.ownerOnly !== true"""),
],
'site/js/core/protection.js': [
    ("""  avf: Object.freeze({""",
     """  "linux-host": Object.freeze({ label: "Enclave Shield (Linux)", cls: "info",
    line: "Your app gets its own virtual machine on a Linux host that proved, through its TPM, that it booted one listed host image with Secure Boot on. The host system, the machine's owner and anyone with physical access stay trusted, and its memory is not encrypted." }),
  avf: Object.freeze({"""),
],
'site/js/core/verify.js': [
    ("""export const TIER_NAMES = { snp: "AMD SEV-SNP", avf: "phone pVM", "hv-node": "Enclave Shield", vbs: "Windows VBS" };""",
     """export const TIER_NAMES = { snp: "AMD SEV-SNP", avf: "phone pVM", "hv-node": "Enclave Shield", "linux-host": "Enclave Shield", vbs: "Windows VBS" };"""),
    ("""  if (m === "vbs") return""",
     """  if (m === "linux-host") return "an Enclave Shield host on Linux. The relay verifies its TPM quote and measured host image when it attaches; this page cannot run that check yet.";
  if (m === "vbs") return"""),
],
}

def patch(root):
    for name, patches in FILES.items():
        path = root.rstrip('/') + '/' + name
        s = open(path, encoding='utf-8').read()
        for old, _ in patches:
            if s.count(old) != 1:
                raise SystemExit('anchor not found exactly once in %s: %r' % (name, old[:70]))
        for old, new in patches:
            s = s.replace(old, new)
        open(path, 'w', encoding='utf-8').write(s)

if __name__ == '__main__':
    patch(sys.argv[1])
