// The Linux Shield host's tenant lane (docs/design/linux-shield-host.md, stage 4): when a Linux host without a
// confidential processor may take other owners' apps, and which app it serves now. OFF unless this relay's operator
// sets LINUXHOST_MARKET=1; with it off nothing here changes any verdict.
//
// What this lane is NOT: host exclusion. The host's boot is attested (TPM quote, Secure Boot, one listed image, the
// boot's host key) and each app's launch is vouched for by that key; nothing shows the host cannot read a guest. So
// the lane is for deployments whose owner asked for it BY NAME. A deployment that names no backend is the Shield
// tier's on the hosts that isolate an app from their own system; it is never taken here for a stranger.
//
// CAPACITY (eligible): the relay's own verdicts only. The row is a linux-host tunnel whose attach the hub verified
// (it holds the boot's host key from that verdict), whose name is registered on chain and whose attach was signed by
// that operator (the hub's row carries `ownerOnly` and `operator` only then), and whose id is that registered endpoint's. The one thing
// taken from the host's own words narrows: it must say its operator opened it (availability.scope "market").
//
// PER APP (servesUntil, certificate): the deployment is public, active, leased to THIS row, names
// isolation.require "linux-host-vm" and no TEE, and its catalog version is approved and lists a Linux host launch.
// The relay then asks the host, through the tunnel, for the guest's fresh document over the relay's own nonce: the
// host connects to the guest's front on its loopback, notes the key that connection presented and returns both. The
// document is accepted (relay/linuxhost-report.mjs judgeLinuxHostLaunchReport) when its report is signed by the host
// key of the attach this relay authenticated, lists a launch digest of the version at its SVN or above, names this
// deployment, and binds that TLS key and the nonce. Only then is the deployment served for TTL, and a certificate
// issued only for exactly that TLS key. A failure that says nothing about the app (busy, unreachable, the chain)
// leaves the last verdict to expire on its own; any other revokes it.
import { randomBytes, createHash } from "node:crypto";
import { CATALOG_REF_RE, versionRefusal } from "./measurement-predict.mjs";
import { judgeLinuxHostLaunchReport, versionLinuxHostLaunch } from "./linuxhost-report.mjs";

export const LINUXHOST_MARKET_BACKEND = "linux-host-vm";
const TTL_MS = 10 * 60_000, REFRESH_MS = 4 * 60_000;
const TRANSIENT = [/^RPC Request failed/, /^HTTP request failed/, /^The request took too long/, /^Request timed out/, /^fetch failed/,
  /^tunnel request timeout/, /^no tunnel for/, /^Linux host verification busy/, /^no evidence from the live host/, /^only \d+ of \d+ RPCs answered /];
export const linuxHostTransient = (m) => TRANSIENT.some((r) => r.test(String(m || "")));
const fingerprint = (d) => JSON.stringify([String(d.id).toLowerCase(), String(d.runner).toLowerCase(), d.appRef, d.configCid, !!d.isPublic, Number(d.cpuMilli),
  Number(d.gpuMilli), !!d.active, String(d.owner || "").toLowerCase()]);

/** Why this lane does not serve the deployment's OPTIONS, or null (the ledger row only; the catalog and evidence come after). */
export function linuxHostMarketRefusal(d) {
  if (!d || d.active !== true) return "the deployment is not active";
  if (d.isPublic !== true) return "only public deployments are served by a Linux Shield host";
  // a share of a card (thousandths of one card): the host claims it only when one of its cards has that share left and
  // routes the guest to that card's Shield worker (network/linuxhost-lease-loop.mjs); more than one card is no share
  const g = Number(d.gpuMilli);
  if (!Number.isInteger(g) || g < 0 || g > 1000) return "a Linux Shield host sells at most one whole card to a deployment";
  let env; try { env = JSON.parse(String(d.configCid || "").trim() || "null"); } catch { return "the options envelope is not JSON"; }
  if (!env || typeof env !== "object" || Array.isArray(env)) return `the deployment does not name ${LINUXHOST_MARKET_BACKEND}`;
  const iso = env.isolation;
  if (!iso || typeof iso !== "object" || Array.isArray(iso) || Object.keys(iso).some((k) => !["require", "cpuTee", "gpuTee"].includes(k)))
    return `the deployment does not name ${LINUXHOST_MARKET_BACKEND}`;
  if (["cpuTee", "gpuTee"].some((k) => iso[k] !== undefined && iso[k] !== false)) return "the deployment requires a TEE, and this host has none";
  if (iso.require !== LINUXHOST_MARKET_BACKEND) return `the deployment does not name ${LINUXHOST_MARKET_BACKEND}`;
  return null;
}

export function createLinuxHostMarket({ hub, enabled = false, confirmRow, readCatalog, now = Date.now, log = console.warn } = {}) {
  const on = enabled === true;
  const apps = new Map();       // `${row.name}|${d.id}` -> { until, checked, fingerprint, keyFp, hostKey, tlsSpkiSha256, measurement }
  const attempts = new Map();   // same key -> last attempt (ms)
  let active = 0, refreshing = false;
  const info = (row) => (row && row.name ? hub.info(row.name) : null);
  const hostKeyOf = (t) => { const k = t && t.linuxHost && t.linuxHost.boot && t.linuxHost.boot.hostKey; return /^[0-9a-f]{64}$/.test(String(k || "")) ? String(k) : null; };
  function eligible(row) {
    if (!on || !row || row.tunnel !== true || row.mode !== "linux-host" || !/^0x[0-9a-f]{64}$/i.test(String(row.id || ""))) return false;
    if (!row.availability || row.availability.scope !== "market") return false;
    // the hub's own row fields (relay/tunnel.js rows): ownerOnly and operator are set only when the name's registered
    // owner signed this attach and the hub holds it as serving; the same fields the owner-only rule rests on
    if (row.ownerOnly !== true || !/^0x[0-9a-f]{40}$/.test(String(row.operator || ""))) return false;
    const t = info(row);
    return !!(t && t.mode === "linux-host" && hostKeyOf(t));
  }
  const keyOf = (row, d) => `${row.name}|${String(d.id).toLowerCase()}`;
  function servesUntil(row, d) {
    if (!eligible(row) || !d) return 0;
    const a = apps.get(keyOf(row, d)), t = info(row);
    if (!a || a.until <= now() || a.fingerprint !== fingerprint(d) || a.keyFp !== t.keyFp || a.hostKey !== hostKeyOf(t) || linuxHostMarketRefusal(d)) return 0;
    if (String(d.runner).toLowerCase() !== String(row.id).toLowerCase() || Number(d.leaseUntil) * 1000 <= now()) return 0;
    return Math.floor(Math.min(a.until, Number(d.leaseUntil) * 1000) / 1000);
  }
  async function expectedApp(d) {
    const ref = CATALOG_REF_RE.exec(String(d.appRef || ""));
    if (!ref) throw new Error("catalog app reference required");
    const c = await readCatalog(ref[1].toLowerCase(), Number(ref[2]));
    const refusal = versionRefusal(c && c.app, c && c.version, false);
    if (refusal) throw new Error(refusal);
    // the version's own list (the same reading as network/snp-vm-app.mjs snpVmExpectation)
    let cfg; try { cfg = JSON.parse(String(c.version.config ?? "")); } catch { cfg = null; }
    if (!cfg || cfg.runtime !== "sev-snp-vm") throw new Error("the version is not a whole-VM app");
    // one list for every Shield host, shield.launch; the Linux entries are this lane's (versionLinuxHostLaunch also
    // reads the older separate linuxHost section)
    const launch = versionLinuxHostLaunch(cfg);
    if (launch === undefined) throw new Error("the version lists no Enclave Shield launch for a Linux host");
    return launch;
  }
  async function admit(row, candidate, csrSpkiSha256) {
    if (!eligible(row)) return { ok: false, reason: "not an admitted Linux Shield market host" };
    if (active >= 2) return { ok: false, reason: "Linux host verification busy; retry shortly" };
    active++;
    const k = keyOf(row, candidate);
    attempts.set(k, now());
    try {
      const id = String(candidate.id).toLowerCase();
      const d = await confirmRow(id);
      const opt = linuxHostMarketRefusal(d);
      if (opt) throw new Error(opt);
      if (String(d.runner).toLowerCase() !== String(row.id).toLowerCase() || Number(d.leaseUntil) * 1000 <= now())
        throw new Error("the deployment is not leased to this host");
      const launch = await expectedApp(d);
      const t = info(row), keyFp = t.keyFp, hostKey = hostKeyOf(t);
      const nonce = randomBytes(32);
      const got = await hub.fetchJson(`tunnel://${row.name}`, `/v1/linuxhost/app-evidence?deployment=${id}&nonce=${nonce.toString("hex")}`);
      if (!got || typeof got !== "object" || got.error || typeof got.spki !== "string" || !/^[A-Za-z0-9+/]{40,6000}={0,2}$/.test(got.spki))
        throw new Error(`no evidence from the live host${got && got.error ? `: ${String(got.error).slice(0, 120)}` : ""}`);
      const spki = Buffer.from(got.spki, "base64");
      // the host key comes from the attach this relay authenticated, never from the answer
      const v = judgeLinuxHostLaunchReport(got.document, spki, nonce, { deploymentId: id, launch, hostKey: Buffer.from(hostKey, "hex") });
      if (!v.ok) throw new Error(v.reason);
      const tlsSpkiSha256 = createHash("sha256").update(spki).digest("hex");
      if (csrSpkiSha256 !== undefined && csrSpkiSha256 !== tlsSpkiSha256) throw new Error("the certificate key differs from the guest's evidenced TLS key");
      const again = info(row);
      if (!again || again.keyFp !== keyFp || hostKeyOf(again) !== hostKey) throw new Error("the host re-attached during verification");
      const current = await confirmRow(id);
      if (fingerprint(current) !== fingerprint(d) || Number(current.leaseUntil) * 1000 <= now()) throw new Error("the deployment changed during verification");
      const until = now() + TTL_MS;
      apps.set(k, { until, checked: now(), fingerprint: fingerprint(d), keyFp, hostKey, tlsSpkiSha256, measurement: v.measurement });
      log(`[linuxhost-market] verified ${row.name}/${id.slice(0, 10)}: launch ${String(v.measurement).slice(0, 12)} (SVN ${v.guestSvn}), TLS key ${tlsSpkiSha256.slice(0, 12)}`);
      return { ok: true, spkiSha256: tlsSpkiSha256, until };
    } catch (e) {
      if (!linuxHostTransient(e.message)) apps.delete(k);
      return { ok: false, reason: e.message };
    } finally { active--; }
  }
  async function refresh(hosts, rows) {
    if (!on || refreshing) return;
    refreshing = true;
    try {
      for (const row of hosts.filter(eligible)) {
        const leased = rows.filter((d) => d && d.active === true && d.isPublic === true && String(d.runner).toLowerCase() === String(row.id).toLowerCase()
          && Number(d.leaseUntil) * 1000 > now() && !linuxHostMarketRefusal(d)).slice(0, 16);
        for (const d of leased) {
          const k = keyOf(row, d), a = apps.get(k);
          if (attempts.has(k) && now() - attempts.get(k) < REFRESH_MS / 4) continue;
          if (a && now() - a.checked < REFRESH_MS && servesUntil(row, d)) continue;
          const r = await admit(row, d);
          if (!r.ok) log(`[linuxhost-market] ${row.name}/${String(d.id).slice(0, 10)}: ${r.reason}`);
        }
      }
      for (const [k, a] of apps) if (a.until <= now()) apps.delete(k);
    } finally { refreshing = false; }
  }
  /** The deployments this row serves now through this lane, each with its `until` (unix seconds) and what was verified. */
  function served(row, rows) {
    if (!eligible(row)) return [];
    const t = Math.floor(now() / 1000);
    return (rows || []).map((d) => { const until = servesUntil(row, d), a = until ? apps.get(keyOf(row, d)) : null;
      return { id: String(d.id).toLowerCase(), until, ...(a ? { checkedAt: Math.floor(a.checked / 1000), keySha256: a.tlsSpkiSha256, launch: a.measurement } : {}) }; })
      .filter((x) => x.until > t);
  }
  /** Is a verdict still owed for a deployment this lane could serve (a host that just attached)? */
  function pending(row, d) { return eligible(row) && !!d && !linuxHostMarketRefusal(d) && !apps.has(keyOf(row, d)) && !attempts.has(keyOf(row, d)); }
  return { enabled: on, eligible, servesUntil, served, refresh, pending, certificate: (row, d, spki) => admit(row, d, spki) };
}
