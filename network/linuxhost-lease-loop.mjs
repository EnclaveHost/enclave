// A Linux host's lease loop (docs/design/linux-shield-host.md, item 2 of "Hosting apps"; LAB): find work on the
// ledger this host may take, claim it, start it (linuxhost-app-runner.mjs), keep the lease while the guest runs, prove
// the time, and give the lease back when the guest is gone. The chain is windows/node/chain.mjs, unchanged: it has
// nothing of Windows in it, and it is passed in so this file decides policy and nothing else.
//
// What this host takes, all of it required:
//   the backend   this host is Enclave Shield on Linux (the owner's direction, 2026-12-05: Shield is one tier across
//                 platforms). So the rule is the Shield host's (relay/api-relay.js isolationRequireOf): the options
//                 name no backend, or name Shield's ("hyperv-partition-per-app", the name on the ledger since the
//                 Windows host, or "linux-host-vm"), and demand no TEE. A deployment that requires an SNP guest or a
//                 TEE never runs here.
//   the scope     "owner-only" unless the operator set "market": then other owners' public deployments too, each only
//                 when its options name "linux-host-vm" in so many words (the host is not excluded, so no default).
//   the version   a whole-VM version that lists a Linux host launch (linuxHostPlan), nothing else.
//   the ledger    claimableBy, asked last, before the one transaction that costs gas.
// What it never does: start a guest it holds no lease for, or keep a lease for a guest that is not running.
//
// GPU shares: with `cards` (the VRAM of each card this host offers, in MiB) a deployment that bought gpuMilli (thousandths of
// ONE card) is given that share of one card, the fullest card it still fits on, so whole cards stay free for whole-card
// asks. The share goes to the runner ({card, milli, vramMiB}); hostd runs the guest's Shield worker on that card within
// that VRAM. A deployment that marked its GPU optional and finds no share free runs without one. The ledger's claim
// policy reads the same figures (cardGb, gpuShareFree), so nothing is claimed that has no share to run on.
//
// For the network agent a running app leaves <stateDir>/<id>.route.json {deploymentId, appRef, port}, the shape the
// SNP whole-VM manager leaves; it is removed before the lease is given back.
import fs from 'node:fs';
import path from 'node:path';
import { linuxHostPlan, guestNameFor } from './linuxhost-app-runner.mjs';

export const LINUXHOST_BACKEND = 'linux-host-vm';
// the names under which a deployment asks for Enclave Shield; absent asks for it too, as on the Windows host
export const SHIELD_BACKENDS = Object.freeze(['hyperv-partition-per-app', LINUXHOST_BACKEND]);
const ZERO = /^0x0*$/;

/** Why this deployment's options do not ask for a Linux host, or null. `raw` is the ledger's options field. */
export function linuxHostOptInRefusal(raw) {
  let o; try { o = JSON.parse(String(raw || '').trim() || 'null'); } catch { return 'its options are not readable JSON'; }
  if (o === null) return null;   // no options at all: no requirement
  if (typeof o !== 'object' || Array.isArray(o)) return 'its options are not a JSON object';
  const iso = 'isolation' in o ? o.isolation : {};
  if (!iso || typeof iso !== 'object' || Array.isArray(iso)) return 'its isolation option is not readable';
  if (iso.cpuTee === true || iso.gpuTee === true) return 'it requires a TEE, and this host has none';
  if (iso.require !== undefined && !SHIELD_BACKENDS.includes(iso.require)) return `it requires isolation backend ${String(iso.require).slice(0, 60)}, and this host is Enclave Shield`;
  return null;
}

export class LinuxHostLeases {
  /**
   * chain: windows/node/chain.mjs (or a stand-in with the same functions)   enclaveId: this host's registry id
   * run({deploymentId, versionConfig, frontPort}) -> runLinuxHostApp's result   hostd(op, name) -> the host service
   * owners: addresses served in owner-only scope   slots: guests at once   portBase: first loopback front port
   * cards: the VRAM (MiB) of each card offered as shares, or none
   */
  // stepMs: a read of the ledger, the catalog or the host service; sendMs: a lease transaction through its relays; startMs:
  // a guest's start, its image fetch included. Every awaited step is bounded, because a pass waits for its steps and the
  // next pass waits for the last one (linux/host/leased.mjs every): one call that never settles would stop every later
  // pass, which happened on the NucBox on 2026-12-09 (no claim from 20:12Z until a restart).
  constructor({ chain, enclaveId, run, hostd, stateDir, owners = [], scope = 'owner-only', slots = 1, portBase = 18443, retryMs = 15 * 60_000, renewFallbackMs = 120_000, now = Date.now, log = () => {}, onChange = null,
    stepMs = 120_000, sendMs = 600_000, startMs = 45 * 60_000, cards = [] }) {
    if (!chain || !/^0x[0-9a-f]{64}$/.test(enclaveId || '') || typeof run !== 'function' || typeof hostd !== 'function' || !stateDir) throw new Error('the chain, this host\'s id, the runner, the host service and a state directory are required');
    if (!['owner-only', 'market'].includes(scope)) throw new Error('scope is owner-only or market');
    Object.assign(this, { chain, enclaveId, run, hostd, stateDir, scope, slots, portBase, retryMs, renewFallbackMs, now, log, onChange, stepMs, sendMs, startMs });
    this.owners = new Set(owners.map((a) => String(a).toLowerCase()));
    if (!Array.isArray(cards) || cards.length > 16 || !cards.every((v) => Number.isInteger(v) && v >= 256)) throw new Error('cards: up to 16 VRAM sizes in MiB');
    this.cards = [...cards];
    this.apps = new Map();      // id -> { name, port, appRef, since, gpu: { card, milli, vramMiB } | null }
    this.starting = new Map();  // id -> its share while its guest starts: booked, but not an app the passes renew or route
    this.refused = new Map();   // id -> { reason, until }: not asked again before `until`
    this.busy = false;
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }
  #routeFile(id) { return path.join(this.stateDir, id + '.route.json'); }
  // p, or a refusal naming the step once ms pass. The step itself may still finish later; what follows never waits for it.
  #within(p, ms, what) {
    let timer;
    return Promise.race([Promise.resolve(p), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${what} did not answer within ${Math.round(ms / 1000)} s`)), ms); })])
      .finally(() => clearTimeout(timer));
  }
  #read(p, what) { return this.#within(p, this.stepMs, what); }
  #refuse(id, reason) { this.refused.set(id, { reason, until: this.now() + this.retryMs }); this.log(`${id.slice(0, 10)}: ${reason}`); return reason; }
  #mine(d) { return String(d.runner || '').toLowerCase() === this.enclaveId && Number(d.leaseUntil) * 1000 > this.now(); }
  // whoever serves the apps (the network agent's configuration) hears of every start and every end; its failure is its own
  async #changed() { if (this.onChange) try { await this.#read(this.onChange(), 'telling the network agent'); } catch (e) { this.log('telling the network agent failed: ' + String(e.message).slice(0, 160)); } }
  #port() { const used = new Set([...this.apps.values()].map((a) => a.port)); for (let p = this.portBase; ; p++) if (!used.has(p)) return p; }
  /** Thousandths of each card booked by the guests running now. */
  gpuUsedMilli() { const u = this.cards.map(() => 0); for (const g of [...[...this.apps.values()].map((a) => a.gpu), ...this.starting.values()]) if (g) u[g.card] += g.milli; return u; }
  /** What the claim policy reads: the smallest card's size and the largest share one card has left; none without cards. */
  gpuCapacity() {
    if (!this.cards.length) return undefined;
    const used = this.gpuUsedMilli();
    // the CPU is this host's slots, each a VM of one size whatever the deployment's cpuMilli: the loop judges it, so the
    // policy's CPU figure never refuses here (as when it is given no capacity at all)
    return { cardGb: Math.min(...this.cards) / 1024, gpuShareFree: Math.max(...used.map((m) => 1000 - m)) / 1000, cpuShareFree: Number.POSITIVE_INFINITY };
  }
  // false when the deployment's options or its version let it run on cores when no share is free ({"gpu":{"optional":true}})
  #gpuRequired(d, version) {
    let o; try { o = JSON.parse(String(d.configCid || '').trim() || '{}'); } catch { o = {}; }
    if (o && o.gpu && o.gpu.optional === true) return false;
    return !(typeof this.chain.gpuOptionalOfConfig === 'function' && this.chain.gpuOptionalOfConfig(version && version.config));
  }
  // the fullest card a share of `milli` still fits on, or null
  #book(milli) {
    const used = this.gpuUsedMilli(); let best = null;
    used.forEach((m, card) => { if (m + milli <= 1000 && (best === null || m > used[best])) best = card; });
    return best === null ? null : { card: best, milli, vramMiB: Math.floor(this.cards[best] * milli / 1000) };
  }

  /** Why this host does not take `d` now, or null. Reads the catalog; sends nothing. -> { refusal } | { version } */
  async consider(d) {
    const optIn = linuxHostOptInRefusal(d.configCid); if (optIn) return { refusal: optIn };
    const owned = this.owners.has(String(d.owner || '').toLowerCase());
    if (this.scope === 'owner-only' ? !owned : !owned && !d.isPublic) return { refusal: 'this host does not serve its owner' };
    // another owner's deployment (market scope) is taken only when its owner named this backend in so many words: the host
    // is not excluded here, an unnamed backend means the Shield hosts that isolate an app from their own system, and the
    // relay's tenant lane (relay/linuxhost-market.mjs) routes nothing else. Claiming it would hold its money for nothing.
    if (!owned) { let asked; try { asked = JSON.parse(String(d.configCid || '').trim() || '{}')?.isolation?.require; } catch { asked = undefined; }
      if (asked !== LINUXHOST_BACKEND) return { refusal: `its owner did not name ${LINUXHOST_BACKEND}, and this host serves another owner only then` }; }
    let version; try { version = await this.#read(this.chain.resolveAppRef(d.appRef), 'the catalog'); } catch (e) { return { refusal: 'its app version could not be read: ' + e.message }; }
    try { linuxHostPlan(String(version?.config ?? '')); } catch (e) { return { refusal: e.message }; }
    // the node's claim policy compares the required backend by name: this host answers to each of Shield's names
    let named; try { named = JSON.parse(String(d.configCid || '').trim() || '{}')?.isolation?.require; } catch { named = undefined; }
    const policy = this.chain.claimPolicy(d, { ownerAllow: this.owners, enclaveId: this.enclaveId, scope: this.scope, version, isolationBackend: SHIELD_BACKENDS.includes(named) ? named : LINUXHOST_BACKEND, listedAt: 0, privateOk: false, features: null, capacity: this.gpuCapacity() });
    if (policy) return { refusal: policy };
    return { version };
  }

  /** One pass over the ledger: adopt nothing, claim and start what this host may take, up to its slots. */
  async tick() {
    if (this.busy) return; this.busy = true;
    try {
      const rows = await this.#read(this.chain.allDeployments(), 'the ledger');
      for (const d of rows) {
        const id = String(d.id).toLowerCase();
        if (this.apps.has(id) || !d.active) continue;
        if (this.apps.size >= this.slots) break;
        const held = this.#mine(d);
        if (!held && d.runner && !ZERO.test(String(d.runner)) && Number(d.leaseUntil) * 1000 > this.now()) continue;   // another host's
        const r = this.refused.get(id); if (r && r.until > this.now() && !held) continue;
        const { refusal, version } = await this.consider(d);
        if (refusal) { this.#refuse(id, refusal); if (held) await this.#release(id, 'held from before, and no longer taken'); continue; }
        if (!held) {
          let claimable; try { claimable = await this.#read(this.chain.claimableBy(id, this.enclaveId), 'the ledger'); } catch (e) { this.#refuse(id, 'whether it may be claimed could not be read: ' + String(e.message).slice(0, 160)); continue; }
          if (!claimable) { this.#refuse(id, 'the ledger will not let this host claim it'); continue; }
          try { await this.#within(this.chain.claimDeployment(id, this.enclaveId), this.sendMs, 'the claim'); } catch (e) { this.#refuse(id, 'the claim failed: ' + String(e.shortMessage || e.message).replace(/\s+/g, ' ').slice(0, 200)); continue; }
          this.log(`${id.slice(0, 10)}: claimed`);
        }
        await this.#start(id, d, version);
      }
    } finally { this.busy = false; }
  }
  async #start(id, d, version) {
    const port = this.#port();
    // the share is booked before the start, so a second start in the same pass cannot take the same thousandths
    const milli = Math.max(0, Math.min(1000, Math.trunc(Number(d.gpuMilli) || 0)));
    const gpu = milli > 0 && this.cards.length ? this.#book(milli) : null;
    if (milli > 0 && !gpu && this.#gpuRequired(d, version)) {
      this.#refuse(id, `it asks for ${milli / 10}% of a card and no card has that much left`);
      await this.#release(id, 'no card has its share left'); return;
    }
    // booked while the guest starts, apart from the running apps: the renewal pass releases an app whose guest hostd
    // does not list, and a guest that is still fetching its image is not listed yet (the NucBox, 12-23)
    if (gpu) this.starting.set(id, gpu);
    try {
      const r = await this.#within(this.run({ deploymentId: id, versionConfig: String(version.config), frontPort: port, ...(gpu ? { gpu } : {}) }), this.startMs, 'the guest\'s start');
      this.apps.set(id, { name: r.name, port, appRef: d.appRef, configCid: String(d.configCid ?? ''), versionConfig: String(version.config), spkiSha256: r.spkiSha256, since: this.now(), gpu });
      this.starting.delete(id);
      fs.writeFileSync(this.#routeFile(id), JSON.stringify({ deploymentId: id, appRef: d.appRef, port }) + '\n', { mode: 0o600 });
      this.log(`${id.slice(0, 10)}: running as ${r.name}, front on ${port}${gpu ? `, ${gpu.milli / 10}% of card ${gpu.card} (${gpu.vramMiB} MiB)` : ''}`);
      await this.#changed();
    } catch (e) {
      // a lease for a guest that is not running is given back at once: the tenant's money is not held for nothing
      this.starting.delete(id);
      this.#refuse(id, 'it did not start: ' + String(e.message).slice(0, 200));
      await this.#release(id, 'the guest did not start');
    }
  }
  async #release(id, why) {
    const a = this.apps.get(id); this.apps.delete(id);
    fs.rmSync(this.#routeFile(id), { force: true });
    if (a) await this.#changed();   // the network agent stops routing it before the guest stops
    try { await this.#read(this.hostd('stop', a?.name || guestNameFor(id)), 'the host service'); } catch { /* gone, or stopped by the host service later */ }
    try { await this.#within(this.chain.releaseDeployment(id), this.sendMs, 'the release'); this.log(`${id.slice(0, 10)}: released (${why})`); }
    catch (e) { this.log(`${id.slice(0, 10)}: release failed (${String(e.shortMessage || e.message).slice(0, 120)}); the lease lapses by itself`); }
  }

  /** Keep the leases of guests that still run; give back those of guests that do not, or that the ledger ended. */
  async renewDue() {
    if (!this.apps.size) return;
    const list = await this.#read(this.hostd('list'), 'the host service'), running = new Set((list?.guests || []).map((g) => g.name));
    for (const [id, a] of [...this.apps]) {
      if (!running.has(a.name)) { await this.#release(id, 'the guest ended'); continue; }
      let d; try { d = await this.#read(this.chain.readDeployment(id), 'the ledger'); } catch (e) { this.log(`${id.slice(0, 10)}: its lease could not be read (${String(e.message).slice(0, 120)}); asked again next pass`); continue; }
      if (!d.active || !this.#mine(d)) { await this.#release(id, 'the ledger ended the lease'); continue; }
      if (linuxHostOptInRefusal(d.configCid) || d.appRef !== a.appRef) { await this.#release(id, 'the deployment changed'); continue; }
      let lead; try { lead = await this.#read(this.chain.renewLeadMs(id, this.renewFallbackMs), 'the renewal lead'); } catch { lead = this.renewFallbackMs; }
      if (Number(d.leaseUntil) * 1000 - this.now() > lead) continue;
      try { await this.#within(this.chain.renewDeployment(id, { gate: () => (this.apps.has(id) ? null : 'the guest is gone') }), this.sendMs, 'the renewal'); }
      catch (e) { this.log(`${id.slice(0, 10)}: renewal failed: ${String(e.shortMessage || e.message).slice(0, 160)}`); }
    }
  }

  /** Proof of time for every guest the host service still shows. */
  async prove() {
    if (!this.apps.size) return [];
    const list = await this.#read(this.hostd('list'), 'the host service'), running = new Set((list?.guests || []).map((g) => g.name));
    const items = [...this.apps].filter(([, a]) => running.has(a.name)).map(([id]) => ({ id, enclaveId: this.enclaveId, upto: Math.floor(this.now() / 1000) }));
    return items.length ? this.#within(this.chain.checkpointBatch(items), this.sendMs, 'the proof') : [];
  }
}
