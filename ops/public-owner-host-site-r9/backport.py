"""Backport of main f8f996a1a (the public host list shows an owner-only Shield host to every reader, as a status row)
onto the r8 site source:

- site/js/core/pricing.js: ownerHostListed, the rule for that row; the hosted-deployment count builds on it.
- site/components/fleet-list/fleet-list.js: the list takes that rule, with no wallet in it.

python3 -I backport.py SOURCE_ENCLAVE_DIR

The texts are main's. No style sheet changes. Each anchor must match exactly once.
"""
import sys

FILES = {
'site/js/core/pricing.js': [
    ("""export function ownerHostedDeploymentCount(row, nowSec){
  if (!row || row.relay === true || !OWNER_HOST_MODES.includes(row.mode) || row.ownerOnly !== true
      || row.eligible !== false || row.availability?.ok === false) return 0;
  const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
  const seen = Number(row.lastSeen);
  if (!Number.isFinite(seen) || seen <= 0 || now - seen > HOST_STALE_AFTER_SEC) return 0;
""",
     """// Is this an owner-only Shield host the relay has heard from inside the window? Such a host is shown in the public
// host list as what it is: attached and verified, hosting for the owners it is authorized for, and not for sale. The
// row is the relay's public /enclaves row, so showing it tells a reader nothing the API does not.
export function ownerHostListed(row, nowSec){
  if (!row || row.relay === true || !OWNER_HOST_MODES.includes(row.mode) || row.ownerOnly !== true
      || row.eligible !== false || row.availability?.ok === false) return false;
  const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
  const seen = Number(row.lastSeen);
  return Number.isFinite(seen) && seen > 0 && now - seen <= HOST_STALE_AFTER_SEC;
}
export function ownerHostedDeploymentCount(row, nowSec){
  if (!ownerHostListed(row, nowSec)) return 0;
  const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
"""),
],
'site/components/fleet-list/fleet-list.js': [
    ("ownerHostedDeploymentCount, ownerHostCpuCapacity, ownerHostVisibleTo,", "ownerHostedDeploymentCount, ownerHostCpuCapacity, ownerHostListed,"),
    ("    const ownerRows = (this.rows || []).filter(e => ownerHostVisibleTo(e, Enclave.address))", "    const ownerRows = (this.rows || []).filter(e => ownerHostListed(e))"),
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
