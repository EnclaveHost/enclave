import sys
p=sys.argv[1]; s=open(p).read()
def sub(a,b):
    global s
    if s.count(a)!=1: sys.exit("anchor %d: %s"%(s.count(a),a[:70]))
    s=s.replace(a,b)
# claim hints and cheapest-host placement never count a Linux Shield lane host: it claims what names its backend by its
# own ledger pass, takes nothing else, and its low price would otherwise make it the "cheapest" for records it refuses
sub("    const serving = servingEnclaves();\n    const match = prefer ? serving.filter((e) =>",
    "    const serving = servingEnclaves().filter((e) => !measuredHostMarket.eligible(e));   // a lane host claims by its own ledger pass; never hinted\n    const match = prefer ? serving.filter((e) =>")
sub("  const pool = servingEnclaves();\n  if (!fanoutReserve(pool.length)) return { accepted: false, reason: 'Relay busy; placement will retry shortly.' };",
    "  const pool = servingEnclaves().filter((e) => !measuredHostMarket.eligible(e));   // never the cheapest-host answer: a lane host takes only what names its backend\n  if (!fanoutReserve(pool.length)) return { accepted: false, reason: 'Relay busy; placement will retry shortly.' };")
open(p,'w').write(s); print("ok",p)
