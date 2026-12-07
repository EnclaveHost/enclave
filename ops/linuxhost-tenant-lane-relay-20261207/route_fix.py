import sys
p=sys.argv[1]; s=open(p).read()
def sub(a,b):
    global s
    if s.count(a)!=1: sys.exit("anchor %d: %s"%(s.count(a),a[:70]))
    s=s.replace(a,b)
sub("  const pool = servingEnclaves().filter(e => !want.legacy || !isHostOnlyMode(e.mode));",
    "  // a Linux Shield host opened to tenants (relay/linuxhost-market.mjs) is offered only to a request that names its backend:\n  // it takes no other deployment, and its operator is not excluded, so it is never a default answer\n  const pool = servingEnclaves().filter(e => !want.legacy || !isHostOnlyMode(e.mode))\n    .filter(e => (want.isolation === \"linux-host-vm\") === measuredHostMarket.eligible(e));")
sub('      cpuShare: parseFloat(u.searchParams.get("cpuShare") || "0") || 0,\n    };\n    const c = pick(want);',
    '      cpuShare: parseFloat(u.searchParams.get("cpuShare") || "0") || 0,\n      isolation: u.searchParams.get("isolation") || "",\n    };\n    const c = pick(want);')
open(p,'w').write(s); print("ok",p)
