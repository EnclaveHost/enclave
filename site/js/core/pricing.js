import { LINUX_HOST_BACKEND, linuxHostRow, linuxHostMarketRow } from "./isolation-options.js";
/* ============================================================
   Pricing + share math. The deploy page has exactly TWO dials:
   a GPU/VRAM share and a CPU/RAM share, 0-100% each. An app's
   exact specs (VRAM, compute, RAM in the catalog) only set the
   MINIMUM shares those dials allow: spec / server spec, the
   larger of the memory and compute axes per pool, rounded up to
   the whole percent. A GPU app's CPU minimum also lifts its GPU
   minimum (a GPU app's gpuShare must be >= its cpuShare).
   Rate = gpuShare x card rate + cpuShare x node rate.

   THE SERVER SPEC IS ADOPTED LIVE from /availability — the same
   numbers the runners divide by in their own claim gate — never
   trusted from constants. The runners are authoritative: a dial
   floor computed from a card that's even slightly bigger than
   the real one sells a share below every runner's minimum, and
   that deployment is claimable by NOBODY, forever, with its
   funding unrecoverable (2026-07-14, 0xf3d976a0…: "141 GB" here
   vs the H200's probed 140.4 GiB made the console sell 91% of a
   card whose runners demand 92%). The constants below are only
   the pre-fetch fallback, and each sits AT OR BELOW the smallest
   real hardware in the fleet: a wrong fallback must over-ask
   (costs the user pennies), never under-sell.
   ============================================================ */
/* PRICE IS PER ENCLAVE, adopted live like the hardware. Each enclave posts
   what its whole machine costs (askCpu/askGpuPricePerSec6 in /availability,
   its EnclaveRegistry entry on-chain) and a deployment pays that fraction of
   whichever one claims it — so the number to SHOW is the cheapest connected
   enclave's, and the number to CHARGE is the target box's. The constants below
   are only the pre-fetch fallback (the hosted fleet's long-standing prices);
   adoptFleetPrice replaces them with the live floor. */
export const FALLBACK_FULL_RATE = 0.0016667;      // whole card USDC/sec ($6.00/hr)
export const FALLBACK_CPU_NODE_RATE = 0.000834;   // whole node USDC/sec ($3.00/hr)
let PRICE = null;   // { full, node } USDC/sec, cheapest live enclave; null until adopted
// Current prices. `live` says whether a real /availability payload set them.
export function fleetPrice(){
  return { full: PRICE?.full ?? FALLBACK_FULL_RATE, node: PRICE?.node ?? FALLBACK_CPU_NODE_RATE, live: !!PRICE };
}
// Adopt the CHEAPEST posted price from an /availability payload: the relay
// aggregate carries cheapest*PricePerSec6 (min over claiming enclaves), a
// single enclave carries its own ask*. Absent on a fleet that predates posted
// prices — the fallbacks then stand. Returns true when a number changed.
export function adoptFleetPrice(a){
  if (!a || typeof a !== "object") return false;
  const per = (x) => { const v = Number(x); return Number.isFinite(v) && v > 0 ? v / 1e6 : 0; };
  const full = per(a.cheapestGpuPricePerSec6 ?? a.askGpuPricePerSec6);
  const node = per(a.cheapestCpuPricePerSec6 ?? a.askCpuPricePerSec6);
  if (!node) return false;                       // no live price: keep what we have
  const next = { full: full || PRICE?.full || FALLBACK_FULL_RATE, node };
  const changed = !PRICE || PRICE.full !== next.full || PRICE.node !== next.node;
  PRICE = next;
  return changed;
}
/* FREE SELF-HOSTING (ledger rev 12 + registry schema 4). A seller who runs a box
   declares their payout wallet on-chain — EnclaveRegistry.setPayoutWallet, sent
   BY that wallet, which is what makes the declaration unforgeable — and the
   ledger then charges that wallet's own deployments NOTHING to run there. The
   console has to know: quoting somebody $3.00/hr and asking them to fund it,
   when they will be charged nothing, is the exact confusion the feature exists
   to remove. Rows come from the relay's /enclaves table (each carries its
   declared wallet); a fleet on an older registry simply reports none, which
   reads as "everything is charged" — the safe direction.
   Only SERVING boxes count: one that cannot take work would not host it free
   either. */
export function freeEnclavesFor(address, rows){
  if (!Array.isArray(rows)) return [];
  return rows.filter((e) => e && e.serving !== false && hostChargeWaived(e, address));
}

/* Does THIS box charge THIS wallet nothing? The ledger's own test, mirrored
   exactly (EnclaveDeployments._hostRate: `if (e.payoutWallet == d.owner) return 0`).
   Read the row's TOP-LEVEL payoutWallet only — the relay projects that one out
   of the on-chain registry entry, which is the same place the ledger reads it.
   A box also repeats it in its own /availability, and that copy is the box
   TALKING: believing it would let an enclave quote itself as free to a wallet
   the chain will still charge. Two rules ride with this and callers must keep
   them: gate on ledger rev >= 12 (an older ledger never heard of the waiver),
   and compare against the deployment's OWNER, not the connected wallet (a
   vault-owned row is owned by the vault). The publisher fee is never waived —
   it is a third party's money.
   Getting this wrong is not cosmetic: a self-hosted deployment's correct,
   normal state is an EMPTY balance, so pricing it at the box's posted price
   makes every money gate read it as unfundable. */
export function hostChargeWaived(row, owner){
  const a = String(owner || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a) || /^0x0+$/.test(a)) return false;
  return String((row && row.payoutWallet) || "").toLowerCase() === a;
}

// Back-compat aliases for call sites that read a plain number. These follow
// the adopted price, so a module that imported them once still shows the
// current one only if it re-reads via fleetPrice() — prefer that.
export const FULL_RATE = FALLBACK_FULL_RATE;
export const CPU_NODE_RATE = FALLBACK_CPU_NODE_RATE;
export const MIN_COMPUTE_PCT = 1;    // shares are dialed in whole percent (CUDA MPS grain); 1% floor, no fixed 1/7

const FALLBACK = {
  cardVramGb: 140.4,   // H200 as PROBED under CC (nvidia-smi 143771 MiB), not the 141 datasheet
  cardTflops: 989,     // GPU compute per card (H200 FP16 dense)
  nodeVcpus: 16,       // host vCPUs on the enclave
  nodeRamGb: 64,       // host RAM GB on the enclave
  nodeGflops: 1000,    // CPU compute per node in GFLOPS (~16 vCPU; a node is ~1/1000 of a card)
};
let LIVE = null;       // last adopted /availability hardware; null until the first fetch lands

// The hardware every share/minimum divides by right now. `live` says whether
// a real /availability payload has been adopted or the fallbacks still hold.
export function serverSpec(){ return { ...FALLBACK, ...(LIVE || {}), live: !!LIVE }; }

// Adopt the fleet's hardware from an /availability payload (a single enclave's
// or the relay aggregate — both carry the same field names). Prefers the
// relay's spec* fields when present: those are fleet-wide MINIMA, the only
// safe sizing base on a mixed fleet (the plain fields describe the best box,
// and a floor computed on the biggest card under-sells on every smaller one).
// Zero/absent axes (a CPU-only fleet reports no card) keep their previous
// values so GPU math never divides by zero. Returns true when a number
// changed — callers re-render dial floors on that signal.
export function adoptServerSpec(a){
  if (!a || typeof a !== "object") return false;
  const next = { ...FALLBACK, ...(LIVE || {}) };
  let changed = false;
  for (const [key, specKey] of [
    ["cardVramGb", "specCardVramGb"], ["cardTflops", "specCardTflops"],
    ["nodeVcpus", "specNodeVcpus"], ["nodeRamGb", "specNodeRamGb"], ["nodeGflops", "specNodeGflops"],
  ]){
    const v = Number(a[specKey] != null ? a[specKey] : a[key]);
    if (Number.isFinite(v) && v > 0 && v !== next[key]){ next[key] = v; changed = true; }
  }
  if (changed || !LIVE){ LIVE = next; return true; }
  return false;
}

// NOT clamped to 100 — the runner's pctCeil isn't either, and this floor may
// never sit BELOW the runner's or the deployment it sizes is unclaimable. A
// ratio above 100 is the honest answer to "how much of this box would it take":
// 769 means the app needs 7.69 of this card, which no share can buy.
export const pctCeil = (x) => Math.max(MIN_COMPUTE_PCT, Math.ceil(x * 100 - 1e-9));

// GB of weights the named volumes carry on this enclave, from its own
// advertised rows. Volumes it doesn't have count 0 — hasVolumes already
// excludes that box, and inventing a size for a volume nobody published would
// size the dial off a number nothing verified.
export function volGbOf(a, want){
  if (!want || !want.length) return 0;
  const bytes = new Map(((a && a.volumes) || [])
    .filter((v) => v && v.name).map((v) => [String(v.name), Number(v.bytes) || 0]));
  return want.reduce((t, n) => t + (bytes.get(n) || 0), 0) / 1e9;
}
// v: a catalog version's exact specs (zeros = no minimum). `spec` picks the
// hardware to divide by: omitted = the adopted fleet spec (aggregate mode),
// or a specific enclave's hardware from enclaveSpecOf (target mode — the
// quick-deploy modal sizes against the box the deployment would land on).
// `opts.volGb` is the size of the model volumes this deployment will mount on
// that box (volGbOf). It corrects the GPU floor only, exactly as the runner
// does: on a card the weights are resident in the tenant's own slice, so a
// declared vramMb under the volume it names is an under-declaration. On cores
// they are node-charged page cache, never billed to the share, so the CPU
// floor is untouched.
export function minPctsOf(v, spec, opts){
  const s = spec || serverSpec();
  const volGb = Math.max(0, Number(opts && opts.volGb) || 0);
  const vramMb = Number(v && v.vramMb || 0), gpuGf = Number(v && v.gpuGflops || 0);
  const memMb = Number(v && v.memMb || 0), cpuGf = Number(v && v.cpuGflops || 0);
  // catalog cpuGflops floors are in the fleet convention's units (62.5 a vCPU), so they divide by the box's NOMINAL
  // figure (nodeGflopsFloor, enclaveSpecOf), never the measured nodeGflops it publishes
  const cpuOf = (mb, gf) => pctCeil(Math.max(mb / (s.nodeRamGb * 1024), (gf != null ? gf : cpuGf) / (s.nodeGflopsFloor || s.nodeGflops)));
  const cpu = (memMb > 0 || cpuGf > 0) ? cpuOf(memMb) : 1;
  // The same app WITHOUT a card, where its publisher sized that case. On a
  // card the weights are resident in the tenant's VRAM slice and the node
  // holds only the guest; on cores they are in node RAM beside it and the
  // matmuls are the node's work too, so this is a different - larger - floor.
  // Clamped UP against the card case, exactly as the runner's minSharesOf
  // does: the key may only ever RAISE a coreless floor, never lower one.
  const fb = v && v.cpuFallback;
  const cpuNoGpu = fb ? Math.max(cpu, cpuOf(Number(fb.memMb) || 0, Number(fb.cpuGflops) || 0)) : cpu;
  // A version whose publisher marked the card OPTIONAL sets no GPU floor: the
  // app starts without one. Mirrors the runner's minSharesOf exactly — this
  // floor may never sit below the runner's or the deployment is unclaimable.
  // Each axis floors on its own hardware and nothing else: before rev 13 the
  // GPU floor was also lifted to the CPU floor, which only ever encoded the
  // ledger's gpuMilli >= cpuMilli rule, never a real requirement of the app.
  // The volumes correct a declared card figure, never create one — a publisher
  // who declared no VRAM is asking for cores.
  const vramGb = vramMb > 0 ? Math.max(vramMb / 1024, volGb) : 0;
  const need = (vramGb > 0 || gpuGf > 0)
    ? pctCeil(Math.max(vramGb / s.cardVramGb, gpuGf / 1000 / s.cardTflops)) : 0;
  return {
    gpuPct: (v && v.gpuOptional) ? 0 : need,   // the enforceable floor (optional = none)
    gpuNeedPct: need,                          // the TRUE ask on this card; may exceed 100
    cpuPct: cpu,                               // node floor ON A CARD (weights in the VRAM slice)
    cpuPctNoGpu: cpuNoGpu,                     // ...and on cores. Equal unless the version
                                               // declares cpuFallback; never lower.
  };
}
/* WHICH of the two node floors a dial has to clear, given what it buys. Mirrors
   the runner's cpuFloorFor: a 0% GPU dial IS the coreless placement, and a
   GPU-dialled deployment that FALLS BACK to cores is judged there by the same
   coreless floor - so a soft-GPU app dialled for the card case runs on GPU
   boxes and is refused by CPU ones, which is exactly what it asked for. */
export const cpuFloorFor = (mins, gpuPct) => Number(gpuPct) > 0 ? mins.cpuPct : mins.cpuPctNoGpu;
/* Will this box serve the app's model work ON ITS CARD? Mirrors the runner's
   gpuRouting, and must, because it now decides which of the two node floors
   applies as well as which badge to draw.

   A card too small for the app is a card it cannot use - a LOCAL one, where
   the weights are resident in the tenant's VRAM slice and a model that exceeds
   it dies at weight-load. A SHIELDED card is the opposite and this is exactly
   the line gpuRouting draws: offload is per-matmul over the masked protocol,
   the reservation is a budget rather than weight residency, and a model bigger
   than the card is merely SLOWER, never fatal. So it serves any size, and
   "too small" stops being a reason to call the placement coreless.

   Getting this wrong is not cosmetic. metal0's shielded card advertises 214.7
   TFLOPS against eyesoff-ai's declared 320, so the plain ratio says 150% and
   the card looks unusable - while the runner, which knows the card is
   shielded, serves the work on it and charges the card-case node floor. The
   console then demanded 61% of the node for a deployment the runner would take
   at 7%, and no dial the owner could type was accepted. */
export const cardServesApp = (a, mins) =>
  !!(a && a.gpu === true && (a.shielded || Number(mins && mins.gpuNeedPct) <= 100));
/* THE LEDGER REV THAT FREED THE TWO DIALS. Revs <= 12 reverted create() and
   setShares() whenever a non-zero gpuMilli sat below cpuMilli, so every client
   that builds one of those transactions had to lift the GPU dial to match — a
   silent up-sell to whole percents of card the deployer never asked for.

   Rev 13 drops the rule. The lift therefore survives ONLY as compatibility
   with a ledger that has not been redeployed yet, which is why it takes a live
   rev instead of being deleted outright: on rev 13 it is the identity, and the
   dials mean exactly what they say. Callers that hold a rev pass it here;
   `sharesLegalOn` is the matching pre-flight check for the ones that refuse
   rather than rewrite. */
export const SPLIT_SHARES_REV = 13;
export const liftSharesForLedger = (s, rev) =>
  Number(rev) >= SPLIT_SHARES_REV || !(s.gpuPct > 0) || s.gpuPct >= s.cpuPct
    ? s : { ...s, gpuPct: s.cpuPct };
export const sharesLegalOn = (gpuPct, cpuPct, rev) =>
  Number(rev) >= SPLIT_SHARES_REV || !(gpuPct > 0) || gpuPct >= cpuPct;
// What a deployer SHOULD buy to get the card on a gpuOptional version: the
// slice its declared axes ask for. Not a floor — a recommendation the deploy
// dials start at, so "GPU preferred" doesn't quietly become "GPU never".
export function wantedGpuPct(v, spec){
  const s = spec || serverSpec();
  const vramMb = Number(v && v.vramMb || 0), gpuGf = Number(v && v.gpuGflops || 0);
  if (!(v && v.gpuOptional) || (vramMb <= 0 && gpuGf <= 0)) return 0;
  return pctCeil(Math.max(vramMb / 1024 / s.cardVramGb, gpuGf / 1000 / s.cardTflops));
}
/* The shares a deploy should START at (quick-deploy buys these outright; the
   console's dials open here). Normally the app's floors — but a floor is what a
   deployment may not go BELOW, and it was never meant to double as the default
   purchase. On a gpuOptional version the two differ by an entire card: the GPU
   floor is 0, so buying the floor deployed a model app onto CPU cores with
   nothing on screen saying the card had been skipped. Start at the slice the
   version declares instead. The floors are unchanged and still gate the dials,
   so dialling back down to CPU-only stays available — deliberately, not by
   default. `cap` (the on-chain per-deployment GPU cap, in percent) trims a soft
   slice rather than making the app undeployable: the card is a preference, and
   create() would refuse anything above the cap.

   The slice is what the version asks for and nothing more: a CPU-heavy soft-GPU
   app starts at its small declared card slice beside its large node slice. On a
   pre-13 ledger the caller runs the result through liftSharesForLedger, which
   is the only thing that will still round the card up to clear create(). */
export function startSharesFor(v, spec, cap, onCores){
  const mins = minPctsOf(v, spec);
  // The node dial starts at the floor for the placement this is actually
  // headed for, which on a version with a cpuFallback are two different
  // numbers. Deliberately NOT the larger of them: a deployment landing on a
  // card holds its weights in VRAM and would pay for node RAM it never
  // touches. The cost of that choice is that such a deployment cannot ALSO
  // fall back to cores at this dial - it stays on GPU boxes - and the modal
  // says so rather than quietly buying the bigger slice for it.
  const cpuPct = cpuFloorFor(mins, onCores ? 0 : 1);
  let want = wantedGpuPct(v, spec);
  if (Number(cap) > 0) want = Math.min(want, Math.floor(Number(cap)));
  return want > mins.gpuPct || cpuPct !== mins.cpuPct
    ? { gpuPct: Math.max(want, mins.gpuPct), cpuPct } : mins;
}
// What the two dials buy on this server spec, and cost per second. `price`
// pins a specific enclave's posted rates ({full, node} USDC/sec, e.g. from
// enclavePriceOf(row)); omitted = the cheapest live enclave, which is what a
// new deployment lands on.
export function shareRates(gpuPct, cpuPct, spec, price){
  const s = spec || serverSpec();
  const p = price || fleetPrice();
  const g = Math.min(100, Math.max(0, Math.round(gpuPct)));
  const c = Math.min(100, Math.max(MIN_COMPUTE_PCT, Math.round(cpuPct)));
  return { rate: (g / 100) * p.full + (c / 100) * p.node, gpuPct: g, cpuPct: c,
           vramGb: (g / 100) * s.cardVramGb, tflops: (g / 100) * s.cardTflops,
           ramGb: (c / 100) * s.nodeRamGb, vcpus: (c / 100) * s.nodeVcpus, gflops: (c / 100) * s.nodeGflops };
}

/* ---- per-enclave targeting (the relay's /enclaves rows) ------------------ */

// One enclave row's POSTED price ({full, node} USDC/sec): what it charges for
// a whole card / whole node. A row that posts nothing falls back to the fleet
// price, so callers always have a number to show.
export function enclavePriceOf(row){
  const a = (row && row.availability) || {};
  const f = fleetPrice();
  const per = (x, fb) => { const v = Number(x); return Number.isFinite(v) && v > 0 ? v / 1e6 : fb; };
  // `shielded` has no fleet fallback on purpose: a shielded card is a seller's
  // own hardware at a price only that seller sets, so there is no list price to
  // fall back to. Absent ask -> undefined -> the pool renders without a rate,
  // which is the honest reading of "this box has not posted one".
  return { full: per(a.askGpuPricePerSec6, f.full), node: per(a.askCpuPricePerSec6, f.node),
           shielded: per(a.askShieldedPricePerSec6, undefined) };
}

// WHAT KIND OF BOX THIS IS, for the badge. Pure, and in this module rather than
// in the fleet row, because the answer is a trust claim and a trust claim needs a
// test more than a renderer needs a helper.
//
// The subtlety that actually bit: a shielded box reports `gpu: true`, because its
// card is real and is sold as one. So `gpu` alone does NOT mean "inside the
// enclave" any more, and reading it that way badges a card sitting on an
// untrusted host as TEE GPU -- the single most misleading thing this UI could
// say, since it tells a buyer their activations are covered by an attestation
// that does not cover them. `shielded` is the discriminator; `gpu` is not.
export function enclaveClassOf(row){
  const a = (row && row.availability) || {};
  const shielded = !!(a.shielded && a.shielded.vramGb > 0);
  // A TUNNEL row the relay did not verify as SEV-SNP (an hv-node host, a token or operator attach) has no TEE for a card to
  // sit in, whatever its own availability says: never "tee-gpu" on its word (enclave-87's (B); the NucBox says gpu:false
  // today, and the badge must not depend on that).
  const unverifiedTunnel = !!(row && row.tunnel && row.mode !== "snp");
  const gpu = a.gpu === true && !unverifiedTunnel;
  if (shielded) return { kind: "shielded-gpu", inTee: false, shielded: true, hasCard: true };
  if (gpu)      return { kind: "tee-gpu",      inTee: true,  shielded: false, hasCard: true };
  return { kind: "cpu", inTee: false, shielded: false, hasCard: false };
}

// Does this box have a CPU TEE at all? Answered from EVIDENCE, never from the
// box's flavor: a CPU-only row is not "a TEE CPU because it has no card", and a
// box with some other root of trust (a phone-anchored host, one day) must not
// inherit a green pill it did not prove. Two sources count, in this order:
//   - availability.teeCpu: the technology the box DETECTED from its own
//     attestation document ("amd-sev-snp" / "intel-tdx"). A metal dev box
//     reports its unattested format here, which is a known NO.
//   - row.mode === "snp": the relay verified a fresh SEV-SNP quote (AMD
//     signature chain included, METAL_REQUIRE_VCEK defaults on) from this
//     tunnel box when it attached. Proof from the relay's side, and the only
//     evidence a build that predates the field can offer.
//   - row.mode === "avf": the relay verified an Android protected-VM
//     attestation chain, rooted at Google, naming an allowlisted anchor build
//     (relay/avf-verify.mjs): a PHONE-anchored host. Same rule, different root.
// Anything else is UNKNOWN, not "no": an older build simply never said.
//   - row.mode === "vbs": the relay verified a Windows VBS-enclave attestation
//     (relay/vbs-verify.mjs): a CONSUMER PC. Same rule, a weaker boundary, and
//     the badge says so: it protects against the owner's software, not against
//     physical possession (windows/vbs/EVIDENCE.md). Its tier is "vbs" or, when
//     a lab relay admitted a test-signed build, "vbs-dev" (development, unsigned).
export const CPU_TEE_TECHNOLOGIES = { "amd-sev-snp": "AMD SEV-SNP", "intel-tdx": "Intel TDX", "android-avf-pvm": "Android protected VM", "windows-vbs-enclave": "Windows VBS enclave" };
// The consumer tier: real evidence, a different threat model. Copy for the badge.
export const CPU_TEE_CONSUMER = { "windows-vbs-enclave": "VBS enclave on a consumer PC: protects against the owner’s software, not physical possession" };
// The phone tier under construction: CPU-only inference inside a Pixel's protected VM, the pVM's
// attestation chain verified by the relay at attach, admission by proven capability. Its UI
// identity is the amber ("orange") badge, and its copy is future tense until reviewed evidence
// says otherwise: it is NOT tenant app hosting and NOT the server isolation contract, so a row
// wearing it is never sellable app capacity (computeEligibleOf below).
export const CPU_TEE_PHONE = { "android-avf-pvm": "pVM CPU: CPU-only inference inside the phone’s protected VM; a tier under construction, not yet available" };
export const PVM_CPU_TIER = "pvm-cpu";   // the relay's row.tier for an admitted phone (relay/pvm-cpu-tier.mjs); never read from the box
export const CPU_TEE_DEV_TIERS = { "vbs-dev": "development, unsigned" };
export function teeCpuOf(row){
  const a = (row && row.availability) || {};
  // A TUNNEL row's own word about its CPU is not evidence: the hub verified (or did
  // not verify) a quote at attach, and that verdict is `row.mode`. Only a dialed,
  // first-party row may present its technology itself, read from its measured
  // image's attestation document. A token-attached tunnel that says
  // teeCpu:"amd-sev-snp" therefore reads below as a self-report, never as real.
  const claimed = typeof a.teeCpu === "string" && a.teeCpu ? a.teeCpu : null;
  const tech = row && row.tunnel ? null : claimed;
  // The tier is the RELAY's verdict (row.tier, written when it verified the attestation), and the
  // box's own copy only fills in for an older relay that recorded none. A node must not be able to
  // promote itself out of the development tier by saying so in its own /availability, which is the
  // same rule payoutWallet follows in the registry: never believe a box quoting itself.
  const tier = (row && typeof row.tier === "string" && row.tier) ? row.tier : (typeof a.tier === "string" && a.tier ? a.tier : null);
  // The phone tier is the RELAY's verdict: row.tier === "pvm-cpu" after it admitted a capability
  // report. A phone whose chain was verified but whose report was not (yet) admitted is a verified
  // protected VM and nothing more, and its own availability.tier never promotes it.
  const phoneTiered = !!(row && row.tunnel && row.tier === PVM_CPU_TIER);
  const real = (technology, source) => ({ real: true, known: true, technology, label: CPU_TEE_TECHNOLOGIES[technology], source,
                                          consumer: !!CPU_TEE_CONSUMER[technology],
                                          note: CPU_TEE_CONSUMER[technology] || (CPU_TEE_PHONE[technology] ? (phoneTiered ? CPU_TEE_PHONE[technology]
                                                : "Protected VM verified at attach; no pVM CPU capability report admitted yet, so this phone is not in the tier") : null),
                                          phone: !!CPU_TEE_PHONE[technology] && phoneTiered, phoneUntiered: !!CPU_TEE_PHONE[technology] && !phoneTiered,
                                          tier: CPU_TEE_CONSUMER[technology] ? tier : null, dev: CPU_TEE_DEV_TIERS[tier] || null });
  if (tech && CPU_TEE_TECHNOLOGIES[tech]) return real(tech, "attestation");
  if (row && row.tunnel && row.mode === "snp") return real("amd-sev-snp", "relay");
  if (row && row.tunnel && row.mode === "avf") return real("android-avf-pvm", "relay");
  if (row && row.tunnel && row.mode === "vbs") return real("windows-vbs-enclave", "relay");
  // a tunnel admitted on a token or an operator key that SAYS it has a TEE: a known claim, unverified
  if (row && row.tunnel && claimed) return { real: false, known: true, technology: claimed, label: CPU_TEE_TECHNOLOGIES[claimed] || claimed, source: "self-reported", consumer: false, note: null, tier: null, dev: null, unverified: true };
  if (tech) return { real: false, known: true, technology: tech, label: tech, source: "attestation", consumer: false, note: null, tier: null, dev: null };
  return { real: false, known: false, technology: null, label: null, source: null, consumer: false, note: null, tier: null, dev: null };
}

// Tenant-compute eligibility, the client-side twin of the relay's rule
// (relay/api-relay.js computeEligible): a box may be offered as a deploy target,
// counted as sellable capacity, or proposed as a move target only on hardware
// EVIDENCE for the contract it would be sold under, never on its own word. Today
// only a confidential CPU proves that contract: the relay's verified SNP attach
// for a tunnel, or the technology a first-party dialed box's attestation document
// presented. The relay's explicit `eligible` verdict (rows since 2026-09-23)
// outranks the local rule; rows from an older relay fall back to it. Verified
// evidence for a DIFFERENT contract (a protected-VM chain, a VBS enclave report)
// is real evidence and still not tenant-compute eligibility, which is why this
// is not simply teeCpuOf(row).real.
export const CONFIDENTIAL_CPU = new Set(["amd-sev-snp", "intel-tdx"]);
// The rows a deployment may be ranked, quoted or targeted on. An opened Linux Shield host takes only a record that names
// its backend (v.isolationRequire, the record's isolation.require), and such a record goes nowhere else; every other
// deployment never sees a Linux host, whatever its price. The relay's /route and placement hold the same rule.
function forIsolation(v, rows){
  const lane = !!v && v.isolationRequire === LINUX_HOST_BACKEND;
  return (rows || []).filter((e) => lane ? linuxHostMarketRow(e) : !linuxHostRow(e));
}
export function computeEligibleOf(row){
  if (!row || row.relay === true) return false;
  if (typeof row.eligible === "boolean") return row.eligible;
  const t = teeCpuOf(row);
  return t.real === true && CONFIDENTIAL_CPU.has(t.technology);
}

/** How long a row may go unheard-from before the public list stops calling it live. Mirrors the
 *  relay's own STALE_AFTER_SEC default; the relay already drops silent rows, so this is a second
 *  line rather than the only one. */
export const HOST_STALE_AFTER_SEC = 3600;

/**
 * Does this row belong in the PUBLIC app-host inventory - the list a reader treats as "what can I
 * deploy on right now"?
 *
 * Only on the relay's own current verdict, and only when every part of it is positive:
 *
 *   serving === true      the relay routes work here NOW. Strictly true: a missing verdict is not
 *                         a yes, and availability.claimEnabled is the BOX's word about itself and
 *                         never overrides the relay's serving:false.
 *   eligible             the box proved the isolation contract it would be sold under
 *                         (computeEligibleOf: the relay's verdict when it sends one, the same rule
 *                         mirrored from verified evidence when it does not). Relay-only rows are
 *                         false there, so they are excluded here.
 *   not stale             a row the relay has not heard from inside the window is not live.
 *
 * What this deliberately does NOT do is explain itself on the page. A host that is attached and
 * healthy but takes no tenant work is real and its reasons are real, and they belong in the API
 * (/enclaves carries status, eligible, ineligible and notClaiming) and in host management - not as
 * a paragraph of security caveats in a list of machines a reader is about to buy from. That list
 * printed exactly one such paragraph, for a consumer PC whose operator key had run out of gas, for
 * a day and a half, under the heading "what can I deploy on right now".
 */
export function appHostVisible(row, nowSec){
  // an opened Linux Shield host keeps ownerOnly on its row (the edge rule rests on it) and is for sale to the deployments
  // that name it; its pill says what it is (pool-badges.js)
  if (!row || row.relay === true || (row.ownerOnly === true && !linuxHostMarketRow(row))) return false;
  if (linuxHostRow(row) && !linuxHostMarketRow(row)) return false;
  if (row.serving !== true) return false;
  if (computeEligibleOf(row) !== true) return false;
  const seen = Number(row.lastSeen || 0);
  const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
  if (seen > 0 && now - seen > HOST_STALE_AFTER_SEC) return false;
  return true;
}

// Display-only inventory of owner-authorized work. This never grants marketplace
// eligibility or adds capacity to pricing/placement. Leases come from the relay.
// Enclave Shield is one tier on two platforms: a Windows host attaches as "hv-node" and a Linux host as
// "linux-host" (relay/tunnel.js), and the relay holds both to the same owner-only rule, so both are listed here.
export const OWNER_HOST_MODES = Object.freeze(["hv-node", "linux-host"]);
// Is this an owner-only Shield host the relay has heard from inside the window? Such a host is shown in the public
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
  const deps = Array.isArray(row.servesDeployments) ? row.servesDeployments : [];
  return new Set(deps.filter(d => /^0x[0-9a-f]{64}$/.test(d?.id || "")
    && Number.isFinite(Number(d.until)) && Number(d.until) > now).map(d => d.id)).size;
}

// Personalize inventory using the relay's operator/delegation list. This is
// display filtering, not an authorization boundary or a claim of private data.
export function ownerHostVisibleTo(row, address, nowSec){
  if (!/^0x[0-9a-f]{40}$/i.test(address || "") || /^0x0{40}$/i.test(address)) return false;
  if (!ownerHostedDeploymentCount(row, nowSec)) return false;
  const wallet = address.toLowerCase();
  if (String(row.operator || "").toLowerCase() === wallet) return true;
  const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
  return Array.isArray(row.served) && row.served.some(s =>
    String(s?.owner || "").toLowerCase() === wallet && s.expires != null
    && Number.isFinite(Number(s.expires)) && Number(s.expires) > now);
}

// The pVM CPU tier (shielded/anchor/avf/PVM-CPU.md): a phone whose protected VM the relay attested and whose CPU-only
// capability report it admitted - the row's lane, stamped by the relay from its own verdict, never the box's word. Display-only
// status inventory: it never enters marketplace eligibility, pricing or placement (a pVM is not in the app serving set yet).
export function pvmHostVisible(row, nowSec){
  if (!row || row.relay === true || row.tunnel !== true || row.mode !== "avf" || row.lane !== "pvm-cpu" || row.tier !== "pvm-cpu") return false;
  if (row.availability?.ok === false) return false;
  const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
  const seen = Number(row.lastSeen);
  return Number.isFinite(seen) && seen > 0 && now - seen <= HOST_STALE_AFTER_SEC;
}
// The VM's size as its signed capability report states it (the relay verified the signature); unknown stays null.
export function pvmHostVm(row){
  const vm = row?.pvmCpu?.vm || {};
  const n = v => Number.isInteger(v) && v > 0 ? v : null;
  const memMib = n(vm.memMib);
  return { threads: n(vm.threads), memGb: memMib === null ? null : Math.round(memMib / 102.4) / 10 };
}

// Capacity shown for owner-only hosts uses only that host's reported pool.
// Missing values remain unknown; never substitute the marketplace's server spec.
export function ownerHostCpuCapacity(row){
  const a = row?.availability || {};
  const number = v => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const reported = number(a.cpuShareFree);
  const fraction = reported === null ? null : Math.min(1, reported);
  const vcpus = number(a.nodeVcpus), ramGb = number(a.nodeRamGb);
  const reportedRam = number(a.ramGbFree) ?? (number(a.ramMbFree) === null ? null : a.ramMbFree / 1024);
  const ramFreeGb = reportedRam === null ? null : ramGb === null ? reportedRam : Math.min(ramGb, reportedRam);
  return { fraction, vcpus, vcpusFree: fraction === null || vcpus === null ? null : fraction * vcpus, ramGb, ramFreeGb };
}

// The VRAM a shielded card actually sells: the worker's budget, not the physical
// total. The untrusted host keeps the rest (on a desktop, an X server), and
// quoting the physical number would advertise capacity no tenant can have.
//
// `frac` is what can be LEASED, and on this tier that is NOT what is resident.
// A shielded worker holds only the model's encoded weights -- a 0.5B model is
// ~0.7 GB of a 6.5 GB budget -- and masked activations are transient kilobytes
// that arrive and leave with each exchange. So the card reads ~96% physically
// free while it is fully leased at an 85% share, and quoting that reading told
// a buyer they could rent a card the allocator would refuse them. A tenant's
// share here is a scheduling and billing reservation, not VRAM occupancy, which
// is exactly how it differs from a passed-through card.
//
// `gpuShareFree` is the seller's own allocator answering that question, so it
// is the headline. The physical reading stays available as `freeGb`/`vramFrac`
// for anyone who wants to show what the silicon is doing -- it is honest and
// useful, just not an answer to "how much can I buy". Rows too old to report
// gpuShareFree fall back to the physical ratio rather than showing nothing.
export function shieldedPoolOf(row){
  const a = (row && row.availability) || {};
  const sh = a.shielded;
  if (!sh || !(sh.vramGb > 0)) return null;
  const total = sh.vramBudgetGb > 0 ? sh.vramBudgetGb : sh.vramGb;
  const freeGb = Math.min(sh.vramFreeGb, total);
  // Held by live tenants (protocol 1.3: each reserves its share at HELLO and
  // the worker holds exactly that). The box's vramFreeGb is already net of it;
  // it rides along so a row can say WHY the card is not all free.
  const reservedGb = Number.isFinite(Number(sh.vramReservedGb)) ? Math.max(0, Math.min(total, Number(sh.vramReservedGb))) : 0;
  const clamp = (v) => Math.max(0, Math.min(1, v));
  const vramFrac = total > 0 ? clamp(freeGb / total) : 0;
  // Number.isFinite, not truthiness: 0 is the value this whole change exists to
  // report, and `||` would silently swap a fully-leased card back to 96%.
  const own = !sh.pooled && Array.isArray(a.shieldedCards) ? a.shieldedCards.find(c => c.id === sh.id) : null;
  const lease = Number(own ? own.gpuShareFree : a.gpuShareFree);
  const frac = Number.isFinite(lease) ? clamp(lease) : vramFrac;
  return { total, freeGb, reservedGb, vramFrac, frac, leasableGb: total * frac };
}

// Display aggregate for the host's Shield cards. A pooled report already
// includes its members; distinct-card reports must be summed exactly once.
export function shieldedHostCapacity(row){
  const a = row?.availability || {}, sh = a.shielded;
  if (!sh || sh.available === false) return null;
  const sameCard = (x,y) => x.deviceUuid && y.deviceUuid ? x.deviceUuid === y.deviceUuid
    : x.id != null && y.id != null ? x.id === y.id
    : !!(x.endpoint && y.endpoint && x.endpoint === y.endpoint);
  const inventory = [];
  for (const c of Array.isArray(a.shieldedCards) ? a.shieldedCards : []) {
    if (c && !inventory.some(x => sameCard(x,c))) inventory.push(c);
  }
  const primaryIdentified = sh.deviceUuid || sh.id != null || sh.endpoint;
  // An anonymous primary is an alias for the primary inventory entry, not an
  // additional card. Names alone cannot identify cards (identical models exist).
  const cards = sh.pooled ? [sh] : inventory.length
    ? (primaryIdentified && !inventory.some(c => sameCard(c,sh)) ? [sh, ...inventory] : inventory)
    : [sh];
  const usable = cards.filter(c => c.available !== false && c.vramGb > 0);
  if (!usable.length) return null;
  const positive = v => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null;
  const rates = usable.map(c => {
    let rated = positive(c.cardTflops);
    let measured = positive(c.gmacPerSec);
    if (c.pooled) {
      rated ??= positive(a.cardTflops);
      if (inventory.length && inventory.length === Number(c.cardCount)) {
        if (!rated && inventory.every(x => positive(x.cardTflops))) rated = inventory.reduce((n,x) => n + Number(x.cardTflops), 0);
        if (!measured && inventory.every(x => positive(x.gmacPerSec))) measured = inventory.reduce((n,x) => n + Number(x.gmacPerSec), 0);
      }
    } else if (usable.length === 1 && !inventory.length) rated ??= positive(a.cardTflops);
    return { rated, measured: measured === null ? null : measured * 2 / 1000 };
  });
  const basis = rates.every(r => r.rated !== null) ? 'rated'
    : rates.every(r => r.measured !== null) ? 'measured' : null;
  const pools = usable.map(c => shieldedPoolOf({ availability: {
    shielded: c, gpuShareFree: c.gpuShareFree ?? (c === sh || usable.length === 1 ? a.gpuShareFree : undefined)
  }}));
  const sum = key => pools.reduce((n,p) => n + p[key], 0);
  const total = sum('total'), leasableGb = sum('leasableGb');
  return { total, leasableGb, freeGb: sum('freeGb'), reservedGb: sum('reservedGb'),
    frac: total > 0 ? leasableGb / total : 0,
    cardCount: sh.pooled ? Number(sh.cardCount) || inventory.length || 1 : usable.length,
    names: (sh.pooled && inventory.length ? inventory : usable).map(c => c.device || c.card || 'GPU'),
    basis, tflops: basis ? rates.reduce((n,r) => n + r[basis], 0) : null,
    availableTflops: basis ? rates.reduce((n,r,i) => n + r[basis] * pools[i].frac, 0) : null };
}

// One enclave row's sizing hardware: its own advertised numbers per axis, the
// fallback constants for anything it omits (old builds).
export function enclaveSpecOf(row){
  const a = (row && row.availability) || {};
  const s = { ...FALLBACK };
  for (const k of ["cardVramGb", "cardTflops", "nodeVcpus", "nodeRamGb", "nodeGflops"]){
    const v = Number(a[k]);
    if (Number.isFinite(v) && v > 0) s[k] = v;
  }
  // nodeGflops is MEASURED now (hosts run flops-probe at start), but catalog cpuGflops floors were written in the fleet
  // convention's units, 62.5 a vCPU (risc-box's 250 = 4 vCPUs). Sizing against a box uses that nominal figure.
  const vc = Number(a.nodeVcpus);
  if (Number.isFinite(vc) && vc > 0) s.nodeGflopsFloor = Math.round(vc * 1000 / 16);
  return s;
}

// The model volumes a deployment asks for, off the spec object: `v.volumes`,
// which specOf() fills from the version's approved config and the deploy
// console overrides with the picker's live ticks (an edited config can change
// them before signing). Absent/empty = no volume constraint.
// An enclave row's display name: the relay's `name` field, else the host part
// of its endpoint (tunnel:// rows carry a routing key, not a hostname).
export const nameOf = (row) => (row && row.name)
  || String((row && row.endpoint) || "").replace(/^[a-z]+:\/\//, "").split(".")[0] || "enclave";

export function volsWanted(v){
  const list = Array.isArray(v && v.volumes) ? v.volumes : [];
  return [...new Set(list.map((x) => String((x && x.name) || x || "")).filter(Boolean))];
}
// Does this enclave row advertise every one of them? A row with no `volumes`
// field at all carries none — an enclave that cannot tell us what it has cannot
// be targeted for work that needs a specific volume.
export function hasVolumes(a, want){
  if (!want.length) return true;
  const have = new Set(((a && a.volumes) || []).map((x) => String((x && x.name) || x || "")));
  return want.every((n) => have.has(n));
}

// Which live enclave a deployment of `v` would land on, and the dial floors
// ON THAT BOX. Only CLAIMING enclaves count (same rule as the relay's sizing
// subset — explicit claimEnabled, with non-tunnel rows grandfathered). Among
// boxes that fit, the pick is the CHEAPEST FOR THE BUYER: the lowest minimum
// share, i.e. the biggest hardware — a share sized for it is refused by every
// smaller box's own claim gate, so the prediction stays self-consistent (a
// small box never claims a big-box-sized record). Ties mirror claim routing:
// CPU apps prefer CPU-only boxes (GPU leftovers are the graced fallback),
// then the most free pool wins. The pick is a PREDICTION, not a booking —
// the ledger is an open queue and any box at least as big may claim first —
// but shares sized for the pick are servable by it and by anything bigger.
// Returns { row, name, spec, mins, free:{gpuPct,cpuPct}, queued } — queued:
// the box fits this app but can't START it now (deploys wait on-chain) — or
// { none: "why" } when no live enclave could ever run it.
// EVERY live enclave that could host `v`, ranked: ready boxes first (in the
// preference order above), then structurally-fitting-but-full ones (a deploy
// sized for those queues). Each entry: { row, name, spec, mins, free, gpu,
// queued }. The deploy surfaces render this as the target dropdown — the
// head is the recommended pick, any entry is a valid user choice.
export function rankEnclavesFor(v, rows){
  const claiming = forIsolation(v, rows).filter((e) => e && e.availability && computeEligibleOf(e) && (e.serving != null
    ? e.serving === true   // the relay's explicit verdict (rows since 2026-07-25) outranks the local rule
    : (e.availability.claimEnabled === true || (e.availability.claimEnabled == null && !e.tunnel))));
  const vramMb = Number(v && v.vramMb || 0), gpuGf = Number(v && v.gpuGflops || 0);
  const memMb = Number(v && v.memMb || 0), cpuGf = Number(v && v.cpuGflops || 0);
  // A deployment's GPU need has two strengths. The app's own specs (vram /
  // gpuGflops) are a HARD requirement - no CPU box can ever serve them. A
  // bought GPU share with `gpu.optional` is a PREFERENCE: it wants a card,
  // but a CPU-only box is a legal home and the ledger bills it only the cpu
  // half there (a CPU enclave posts no GPU price). So soft-GPU work ranks
  // every GPU box first and keeps CPU boxes as fallback, rather than either
  // queueing for a card or silently forgetting it wanted one.
  // TWO different softenings, and they must not be confused:
  //   v.gpuOptional     — the PUBLISHER's, from the version config. Demotes the
  //                       version's own axes to a preference, so a CPU box
  //                       becomes a legal home for the app at all.
  //   v.depGpuOptional  — the DEPLOYMENT's, from its options envelope. Softens
  //                       the owner's bought slice only. It can never waive the
  //                       publisher's requirement: an envelope speaks for the
  //                       owner's dial, not for what the app needs to start.
  const hardGpu = (vramMb > 0 || gpuGf > 0) && !(v && v.gpuOptional);
  const softGpu = !hardGpu && (
       (!!(v && v.gpuOptional) && (vramMb > 0 || gpuGf > 0))
    || (!!(v && v.depGpuOptional) && Number(v && v.gpuMilli || 0) > 0));
  const needsGpu = hardGpu;
  const wantVols = volsWanted(v);
  const cand = claiming.map((row) => {
    const a = row.availability, spec = enclaveSpecOf(row);
    const gpu = a.gpu === true;
    // structural fit: could this BOX ever run the app, at any share?
    // Model volumes are PER-BOX, like the card: they are attached to an enclave,
    // not fetched on demand, so a box that doesn't carry every volume this
    // deployment asks for can never run it — its own claim gate refuses the
    // record (supervisor considerClaim). Targeting it anyway would send the
    // claim hint to a box that declines, and the deploy would sit in the open
    // queue waiting for whichever box does carry them.
    const fits = (!needsGpu || (gpu && vramMb / 1024 <= spec.cardVramGb && gpuGf / 1000 <= spec.cardTflops))
              && memMb <= spec.nodeRamGb * 1024 && cpuGf <= (spec.nodeGflopsFloor || spec.nodeGflops)
              && hasVolumes(a, wantVols);
    const mins = minPctsOf(v, spec, { volGb: volGbOf(a, wantVols) });
    // Whether this box would serve the model on CORES rather than its card —
    // a card too small for the app cannot hold it at any share, so the runner
    // falls back (gpuRouting). This used to drive the LABEL only, on the
    // reasoning that "the weights are node-charged either way". That holds for
    // the mmap'd page cache it was written about, and not for the rest: the KV
    // cache, the compute buffers and a wasm64 guest's own linear memory are the
    // tenant's, and on cores they carry what the card was carrying. A version
    // that says so (cpuFallback) is sized HERE, off the same predicate that
    // picks the label, so the floor and the badge can never disagree.
    const cardCanHold = cardServesApp(a, mins);
    const weightsOnCores = hardGpu ? false : (softGpu ? !cardCanHold : true);
    const cpuFloor = cpuFloorFor(mins, weightsOnCores ? 0 : 1);
    const free = { gpuPct: Math.floor((a.gpuShareFree || 0) * 100), cpuPct: Math.floor((a.cpuShareFree || 0) * 100) };
    const now = fits && (!needsGpu || free.gpuPct >= mins.gpuPct) && free.cpuPct >= cpuFloor;
    const name = nameOf(row);
    // what running THIS app on THIS box costs per second at its minimum
    // shares: the box's own posted price times the share its hardware forces.
    // Big-and-dear can beat small-and-cheap, so the ranking compares money —
    // and on a box that would serve this app on cores, the share its hardware
    // forces is the coreless one. Ranking a CPU box by a card-case floor it
    // will not accept priced a target the deployment cannot actually land on.
    const price = enclavePriceOf(row);
    const minRate = shareRates(mins.gpuPct, cpuFloor, spec, price).rate;
    return { row, name, spec, mins, cpuFloor, free, gpu, fits, now, price, minRate, weightsOnCores };
  }).filter((c) => c.fits && (needsGpu ? c.gpu : true));
  // A GPU box CAN serve model-volume work with no GPU share — the tenant gets
  // the ggml CPU backend on the cores it bought, same as on a CPU box — but it
  // must never be the AUTOMATIC choice for it: the card is the scarce thing,
  // and parking cores-only work on a GPU box spends a machine someone else
  // needs. So demote rather than exclude, ahead of price, and let an owner
  // still pick it deliberately (a manual move names its destination).
  // soft-GPU inverts the demotion: the card IS wanted here, so a GPU box is
  // the preferred home and a CPU box is the fallback.
  const demoted = (c) => softGpu ? (c.gpu ? 0 : 1)
                       : ((wantVols.length && !needsGpu && c.gpu) ? 1 : 0);
  // CHEAPEST FIRST, in money — then the old tiebreaks (smallest minimum share,
  // CPU boxes before GPU leftovers for CPU work, most free pool)
  const order = (list) => list.slice().sort((x, y) => (demoted(x) - demoted(y)) || (x.minRate - y.minRate) || (needsGpu
    ? (x.mins.gpuPct - y.mins.gpuPct) || (y.free.gpuPct - x.free.gpuPct)
    : (x.cpuFloor - y.cpuFloor) || ((x.gpu === true) - (y.gpu === true)) || (y.free.cpuPct - x.free.cpuPct)));
  // cpuNn: on this box the app's model volumes run on CPU cores, not a card.
  // TWO ways to land there and the flag covers both: a GPU box hosting a
  // 0-GPU tenant (it has a card, this deployment did not buy it), and a
  // card-less box hosting soft-GPU work (there is no card to buy). Callers
  // label it "CPU only" — what the DEPLOYMENT gets is the decision-relevant
  // fact, and it is true either way; naming the box's own hardware was not
  // (it called metal0 a GPU box).
  // Soft-GPU reads the SIZING verdict rather than "does the box have a card":
  // a card too small to hold the app is a card this deployment cannot use, and
  // the runner will serve it on cores there. Same fact, same source.
  const onCores = (c) => softGpu ? c.weightsOnCores : (wantVols.length && !needsGpu && c.gpu);
  return [...order(cand.filter((c) => c.now)).map((c) => ({ ...c, queued: false, cpuNn: !!onCores(c) })),
          ...order(cand.filter((c) => !c.now)).map((c) => ({ ...c, queued: true, cpuNn: !!onCores(c) }))];
}

// The box a deployment's shares are ALREADY judged against: the enclave
// holding its lease. That runner applies an owner's version change / resize in
// place and gates it on ITS OWN card and node (supervisor minSharesOf), so
// once a lease exists the fleet-wide aggregate is the wrong ruler in both
// directions - it is the SMALLEST box on every axis (over-asks: a version this
// deployment can run reads as unaffordable), while the relay's best-box
// /v1/pricing numbers under-ask on any smaller runner.
// `d` is the ledger record (runner bytes32 + leaseUntil), `rows` the relay's
// /enclaves table, whose row `id` IS that runner. Returns { row, name, spec }
// or null when nothing is pinned - no live lease (the next claim may come from
// any box, so the aggregate's over-ask is right again), an unknown runner, or
// no fleet view at all.
const ZERO_B32 = "0x" + "0".repeat(64);
export function leaseHostOf(d, rows, nowMs){
  const runner = String((d && d.runner) || "").toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(runner) || runner === ZERO_B32) return null;
  if (!(Number(d.leaseUntil) * 1000 > (nowMs == null ? Date.now() : nowMs))) return null;
  const row = (rows || []).find((e) => String((e && e.id) || "").toLowerCase() === runner);
  if (!row || !row.availability) return null;
  return { row, name: row.name || String(row.endpoint || "").replace(/^[a-z]+:\/\//, "").split(".")[0] || "its enclave",
           spec: enclaveSpecOf(row), price: enclavePriceOf(row) };
}

export function pickEnclaveFor(v, rows){
  const claiming = forIsolation(v, rows).filter((e) => e && e.availability && computeEligibleOf(e)
    && (e.availability.claimEnabled === true || (e.availability.claimEnabled == null && !e.tunnel)));
  if (!claiming.length) return { none: "no live enclave is taking work right now" };
  const ranked = rankEnclavesFor(v, rows);
  if (ranked.length) return ranked[0];
  const needsGpu = Number(v && v.vramMb || 0) > 0 || Number(v && v.gpuGflops || 0) > 0;
  // Say which of the two constraints actually bit. "No enclave is big enough"
  // is a lie about a fleet that has the hardware and lacks the weights, and the
  // fix differs per case: attach the volume, pick another model, or resize.
  const wantVols = volsWanted(v);
  const missing = wantVols.filter((n) => !claiming.some((e) => hasVolumes(e.availability, [n])));
  if (missing.length) return { none: `no live enclave carries the model volume ${missing.join(" or ")}` };
  const carriers = wantVols.length ? claiming.filter((e) => hasVolumes(e.availability, wantVols)) : claiming;
  if (!carriers.length)
    return { none: `no single live enclave carries all of ${wantVols.join(" + ")} (a deployment mounts its volumes on ONE box)` };
  // The volumes exist on a box; that box just can't run this app. Name it —
  // otherwise the reader blames the fleet for hardware it does have, on some
  // OTHER box that hasn't got the model.
  if (wantVols.length && carriers.length !== claiming.length){
    const who = carriers.length <= 3 ? carriers.map(nameOf).join(", ") : `${carriers.length} enclaves`;
    return { none: needsGpu && !carriers.some((e) => e.availability.gpu === true)
      ? `this app needs a GPU, and ${who} — the only enclave${carriers.length > 1 ? "s" : ""} carrying ${wantVols.join(" + ")} — ${carriers.length > 1 ? "have" : "has"} none`
      : `${who} carr${carriers.length > 1 ? "y" : "ies"} ${wantVols.join(" + ")}, but ${carriers.length > 1 ? "none has" : "its hardware is not"} big enough for this app's specs` };
  }
  return { none: needsGpu && !claiming.some((e) => e.availability.gpu === true)
    ? "this app needs a GPU and no live enclave has one"
    : "no live enclave's hardware is big enough for this app's specs" };
}

// Where a deployment could be moved RIGHT NOW: every enclave that could host
// it, including the one already holding its lease. Same eligibility rule as the
// deploy target list (rankEnclavesFor) — hardware, model volumes and free pool
// — because a move IS a re-claim: the current runner hands the lease back and
// the fleet claims it again, so a target that would refuse the record at
// create time refuses it here too.
//
// `queued` entries stay in the list on purpose. A box that fits the app but is
// full right now is a legitimate destination: the deployment sits in the open
// queue until that box frees up, exactly like a fresh deploy sized for it. The
// caller labels them so the choice is informed rather than hidden.
export function moveTargetsFor(v, rows, currentRunnerId){
  const cur = String(currentRunnerId || "").toLowerCase();
  return rankEnclavesFor(v, rows)
    .map((c) => ({ ...c, current: !!cur && String((c.row && c.row.id) || "").toLowerCase() === cur }));
}

// Why a deployment has nowhere to go, in the reader's terms. Only called when
// moveTargetsFor came back empty, and deliberately specific: "no other enclave
// fits" sends someone hunting for hardware when the real answer is a dial they
// can change (buy GPU share) or a fleet fact they can act on (only one box
// carries the model).
export function moveBlockReason(v, rows, currentRunnerId){
  const cur = String(currentRunnerId || "").toLowerCase();
  const others = forIsolation(v, rows).filter((e) => e && e.availability && computeEligibleOf(e)
    && String((e.id) || "").toLowerCase() !== cur
    && (e.serving != null ? e.serving === true : e.availability.claimEnabled !== false));
  if (!others.length) return "no other enclave is taking work right now";
  const wantVols = volsWanted(v);
  const needsGpu = Number(v && v.vramMb || 0) > 0 || Number(v && v.gpuGflops || 0) > 0;
  // absent weights first: that is the more fundamental blocker, and both can be
  // true at once (the only other box is a GPU box AND lacks the volume)
  const missing = wantVols.filter((n) => !others.some((e) => hasVolumes(e.availability, [n])));
  if (missing.length) return `no other live enclave carries ${missing.join(" or ")}`;
  return "no other live enclave's hardware fits this app";
}

/* Moving a soft-GPU deployment ONTO a GPU box: what it should re-buy.

   A deployment whose card is optional runs on cores wherever it lands — even
   on a GPU enclave, because the manager grants wasi-nn on the card only to
   tenants holding GPU share. So a move that puts it on a GPU box without
   re-buying the slice quietly delivers the slow thing on the fast machine.

   Returns { gpuPct, cpuPct } to pass to setShares, or null when there is
   nothing to do: the target has no card, the version declares no GPU axes to
   size a slice from (nothing to buy), the deployment already holds one, or the
   card requirement was never optional (a hard-GPU deployment could not have
   been on a CPU box in the first place).

   The slice is sized purely from the version's declared axes — a CPU-heavy app
   moving onto a card buys the small slice it actually wants. On a pre-13 ledger
   the caller passes the result through liftSharesForLedger first, since that
   create()/setShares still refuses a GPU share under the CPU one. */
/* The other direction: moving a GPU-holding deployment onto a CARD-LESS box.

   The shares stay legal there (a soft-GPU record may run on cores) and the
   ledger already stops charging for the card — a box with no GPU posts no GPU
   price, so _hostRate bills only the cpu half. What the slice still costs is
   PLACEMENT: while it holds one, the deployment's minimum share is sized for
   hardware this box does not have, and every future claim reads as GPU work.
   So offer to drop it, and say plainly that it is not about the money.

   Returns { gpuPct: 0, cpuPct } or null when there is nothing to drop. */
export function gpuDowngradeForMove(v, target, boughtGpuMilli, boughtCpuMilli){
  if (!target || !target.row || target.row.availability?.gpu === true) return null;
  if (!(Number(boughtGpuMilli || 0) > 0)) return null;        // nothing bought to give back
  return { gpuPct: 0, cpuPct: Math.max(1, Math.round(Number(boughtCpuMilli || 0) / 10)) };
}

export function gpuUpgradeForMove(v, target, boughtGpuMilli, boughtCpuMilli){
  if (!target || !target.row || target.row.availability?.gpu !== true) return null;
  if (Number(boughtGpuMilli || 0) > 0) return null;          // already buying a card
  // Only the PUBLISHER's flag can size an upgrade, because the slice is sized
  // from the version's declared axes and only that flag makes them a
  // preference. The deployment-level flag softens a slice the owner already
  // bought — so a deployment carrying it is not at 0% GPU and was filtered out
  // above. Checking it here too would just be noise that never fires.
  if (!(v && v.gpuOptional)) return null;
  const want = wantedGpuPct(v, target.spec);
  if (!(want > 0)) return null;                              // no declared axes to size from
  const cpuPct = Math.max(1, Math.round(Number(boughtCpuMilli || 0) / 10));
  return { gpuPct: want, cpuPct };
}
