"""Backport of the site's side of the Linux Shield tenant lane onto the r9 site source: main's site_change.py (the same
replacements main took), and the two readings main already had from 5ae598b08 that r9 lacks: the options reader accepts
linux-host-vm, and the pool pill of an opened Linux host.

python3 -I backport.py SOURCE_ENCLAVE_DIR

Each anchor must match exactly once.
"""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from site_change import FILES, patch

R9_ONLY = {
'site/js/core/isolation-options.js': [
    ("  if (!['', 'snp-guest-per-app', 'hyperv-partition-per-app'].includes(required)) throw new Error('Unrecognized legacy isolation backend; cannot safely replace it.');\n",
     "  // 'linux-host-vm': the owner's explicit choice of an Enclave Shield host on Linux, whose operator is not excluded\n  // (relay/linuxhost-market.mjs). Read here so such a record can be shown and edited; it is never a TEE.\n"
     "  if (!['', 'snp-guest-per-app', 'hyperv-partition-per-app', 'linux-host-vm'].includes(required)) throw new Error('Unrecognized legacy isolation backend; cannot safely replace it.');\n"),
],
'site/js/core/pool-badges.js': [
    ("  return shieldCpu\n",
     "  // A Linux Shield host its operator opened to other owners (relay/linuxhost-market.mjs): the relay verified its boot and\n  // verifies each app's launch; its operator is NOT excluded, and the pill never reads \"tee\".\n"
     "  const linuxShieldCpu = e.tunnel === true && e.mode === \"linux-host\" && e.market === \"linux-host-vm\"\n    && e.eligible === true && e.appEvidenceRequired === true && e.operatorExcluded === false;\n"
     "  if (linuxShieldCpu) return '<span class=\"ap-badge warn\" title=\"Enclave Shield on Linux: the relay verified this host’s measured boot (TPM quote, Secure Boot, a listed host image) and verifies each app’s launch and guest-held TLS key. There is no memory encryption: the machine’s operator is not excluded and can read what runs here. It takes only deployments whose owner chose linux-host-vm.\">cpu · operator not excluded</span>';\n"
     "  return shieldCpu\n"),
],
}

if __name__ == '__main__':
    patch(sys.argv[1], R9_ONLY)
    patch(sys.argv[1], FILES)
