#!/usr/bin/env python3
"""The Linux host tenant lane (main 5ae598b08 + 3310c51bb) onto the live relay's api-relay.js, which is not main's.
usage: backport.py LIVE_api-relay.js OUT_api-relay.js   Every anchor must match exactly once or nothing is written."""
import sys
src, out = sys.argv[1], sys.argv[2]
s = open(src).read()
def sub(a, b):
    global s
    if s.count(a) != 1: sys.exit("anchor matches %d times: %s" % (s.count(a), a[:80]))
    s = s.replace(a, b)
i = s.index('import { createPvmMarket'); j = s.index('\n', i)
s = s[:j+1] + 'import { createLinuxHostMarket } from "./linuxhost-market.mjs";\n' + s[j+1:]
sub('  if (live.some((e) => e.ownerOnly || pvmMarket.eligible(e))) await ledgerRows().catch(() => null);',
    '  if (live.some((e) => e.ownerOnly || pvmMarket.eligible(e) || measuredHostMarket.eligible(e))) await ledgerRows().catch(() => null);')
sub("  pvmMarket.refresh(live, _ledger.rows || []).catch(e => console.warn(`[pvm-market] ${e.message}`));",
    "  pvmMarket.refresh(live, _ledger.rows || []).catch(e => console.warn(`[pvm-market] ${e.message}`));\n  measuredHostMarket.refresh(live, _ledger.rows || []).catch(e => console.warn(`[linuxhost-market] ${e.message}`));")
sub('  return (row.mode === "hv-node" && shieldMarket.configured(row.name)) || (row.mode === "avf" && pvmMarket.eligible(row))',
    '  return (row.mode === "hv-node" && shieldMarket.configured(row.name)) || (row.mode === "avf" && pvmMarket.eligible(row)) || (row.mode === "linux-host" && measuredHostMarket.eligible(row))')
sub('''  if (shieldMarket.eligible(row)) return 0;
  }
  const e = servedEntryNow(row, d.owner, nowSec);
  if (!e) return 0;
  if (!servesBackend(row, isolationRequireOf(d))) return 0;
  return e.expires === null ? lease : Math.min(lease, Number(e.expires));
}''', '''  if (shieldMarket.eligible(row)) return 0;
  }
  const owned = ownerRuleUntil(row, d, lease, nowSec);
  if (owned) return owned;
  // a Linux Shield host its operator opened to tenants (relay/linuxhost-market.mjs; off unless LINUXHOST_MARKET=1)
  if (row.mode === "linux-host") { const m = measuredHostMarket.servesUntil(row, d); if (m) return Math.min(lease, m); }
  return 0;
}
function ownerRuleUntil(row, d, lease, nowSec = Math.floor(Date.now() / 1000)) {
  const e = servedEntryNow(row, d.owner, nowSec);
  if (!e) return 0;
  if (!servesBackend(row, isolationRequireOf(d))) return 0;
  return e.expires === null ? lease : Math.min(lease, Number(e.expires));
}''')
sub('shieldMarket.eligible(e) || pvmMarket.eligible(e);', 'shieldMarket.eligible(e) || pvmMarket.eligible(e) || measuredHostMarket.eligible(e);')
i = s.index('const pvmMarket = createPvmMarket(')
s = s[:i] + '''const measuredHostMarket = createLinuxHostMarket({ hub: tunnelHub, enabled: process.env.LINUXHOST_MARKET === "1", confirmRow,
  readCatalog: catalogReader(catalogClients, catalogAddress) });
if (measuredHostMarket.enabled) console.log("[linuxhost-market] on: an opened Linux Shield host takes deployments that name linux-host-vm, each on its own report");
''' + s[i:]
sub('return row && row.mode === "avf" ? pvmMarket.certificate(row, d, spki) : shieldMarket.certificate(row, d, spki); },',
'''if (row && row.mode === "linux-host") {
                       const lease = Number(d && d.leaseUntil), now = Math.floor(Date.now() / 1000);
                       if (d && isOwnerOnlyRow(row) && String(d.runner || "").toLowerCase() === String(row.id).toLowerCase() && lease > now && ownerRuleUntil(row, d, lease, now) > 0)
                         return { ok: true, spkiSha256: spki };
                       return measuredHostMarket.certificate(row, d, spki);
                     }
                     return row && row.mode === "avf" ? pvmMarket.certificate(row, d, spki) : shieldMarket.certificate(row, d, spki); },''')
sub('  pending: (row, d) => row.mode === "hv-node" && shieldMarket.pending(row, d),',
    '  pending: (row, d) => (row.mode === "hv-node" && shieldMarket.pending(row, d)) || (row.mode === "linux-host" && measuredHostMarket.pending(row, d)),')
a = 'servesDeployments: pvmMarket.served(e, _ledger.rows || []) } : {}),'
if s.count(a) != 1: sys.exit("rows anchor")
s = s.replace(a, a + '''
                                    ...(measuredHostMarket.eligible(e) ? { appEvidenceRequired: true, market: "linux-host-vm", protection: "measured-host", operatorExcluded: false,
                                      attestedDeployments: measuredHostMarket.served(e, _ledger.rows || []) } : {}),''')
open(out, 'w').write(s)
print("written", out)
