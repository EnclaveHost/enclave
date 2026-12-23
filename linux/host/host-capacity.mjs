// linux/host/host-capacity.mjs - what this host offers to apps, as its /availability says it.
//
// A Linux host runs each app as a whole VM of one size, in a fixed number of slots: the owner's choice in apps.conf
// (slots, cpus, memory-mib). That is the capacity it reports, in the fields every other host's /availability uses, so
// the host list reads it like any other row: the whole offer (nodeVcpus, nodeRamGb), what is not leased
// (cpuShareFree, vcpusFree, ramGbFree), the guests running, and the price the registry holds for the whole offer
// (askCpuPricePerSec6: the ledger charges a deployment its share of that). The compute figure (nodeGflops,
// cpuGflopsFree) is there only when the lease service measured one at start (leased.mjs measureHostCompute): an
// unmeasured GFLOPS would read as a measurement, so a host whose measurement did not run states none.
//
// GPU SHARES (gpu below): the host's own graphics cards, sold as shares of a card the way every host sells them. An app
// never receives a card: a Shield worker on its card serves it, and the guest reaches that worker over a vsock route of
// its own (masked offload, or plain when the app turns masking off). A deployment's gpuMilli is thousandths of ONE card,
// so a share never spans cards; gpuShareFree is therefore the largest share any one card has left, and vramFreeGb the
// VRAM left on all of them. The price is per whole card (the registry's figure, as for the CPU).
// Reported the way the Shield host on Windows reports its card: `gpu` stays false (on this fleet it means a card INSIDE
// a measured enclave, and these sit with the owner's system), and the cards ride in `shielded`, one pooled block of
// every card's VRAM, which is what the host list draws (site/js/core/pricing.js shieldedHostCapacity), priced by
// askShieldedPricePerSec6.
//
// The lease service knows these and leaves them in /run/enclave/capacity.json; the tunnel agent, which answers the
// relay, reads that file. It is this host's own word, like every availability figure, and the agent passes on only
// bounded numbers. No dependencies: the agent imports this file as it is.

const whole = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const round1 = (v) => Math.round(v * 10) / 10;

/** The record the lease service writes: its settings, the guests it runs, the registry's price for the whole offer. */
export function capacityRecord({ slots, cpus, memoryMiB, scope }, guests, cpuPricePerSec6 = null, compute = null, gpu = null) {
  if (!whole(slots, 1, 16) || !whole(cpus, 1, 64) || !whole(memoryMiB, 256, 65536)) throw new Error("capacity: settings out of range");
  const g = whole(guests, 0, slots) ? guests : Math.min(Math.max(0, Math.trunc(Number(guests) || 0)), slots);
  const price = Number(cpuPricePerSec6);
  // scope: whose deployments the operator takes (apps.conf scope): "market" only when set so, anything else owner-only
  const out = { slots, cpus, memoryMiB, guests: g, cpuPricePerSec6: Number.isSafeInteger(price) && price > 0 ? price : null, scope: scope === "market" ? "market" : "owner-only" };
  // compute: what the lease service measured at start, { gflops, perVcpu, copies }; anything else is no figure
  const c = computeOf(compute); if (c) out.compute = c;
  // gpu: { cards: [vramMiB of each card offered], usedMilli: [thousandths of each card booked], pricePerSec6, device }
  const cards = gpuOf(gpu); if (cards) out.gpu = cards;
  return out;
}

// The cards offered and what is booked on each, bounded; anything else is no GPU at all.
function gpuOf(g) {
  if (!g || typeof g !== "object" || !Array.isArray(g.cards) || g.cards.length < 1 || g.cards.length > 16) return null;
  if (!g.cards.every((v) => whole(v, 256, 1 << 20))) return null;
  const used = Array.isArray(g.usedMilli) ? g.usedMilli : [];
  if (used.length !== g.cards.length || !used.every((m) => whole(m, 0, 1000))) return null;
  const price = Number(g.pricePerSec6), device = typeof g.device === "string" && /^[A-Za-z0-9 ._()+-]{1,64}$/.test(g.device) ? g.device : null;
  return { cards: [...g.cards], usedMilli: [...used], pricePerSec6: Number.isSafeInteger(price) && price > 0 && price <= 1e9 ? price : null, ...(device ? { device } : {}) };
}

// A measured compute figure, bounded: the GFLOPS of the whole offer, the rate of one copy, and how many copies ran.
const figure = (v) => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1e6;
function computeOf(c) {
  if (!c || typeof c !== "object" || !figure(c.gflops) || !figure(c.perVcpu) || !whole(c.copies, 1, 1024)) return null;
  return { gflops: round1(c.gflops), perVcpu: round1(c.perVcpu), copies: c.copies };
}

/** The /availability fields of a record (as read back from the file), or {} for anything that is not one. */
export function availabilityOf(record) {
  const r = record || {};
  if (!whole(r.slots, 1, 16) || !whole(r.cpus, 1, 64) || !whole(r.memoryMiB, 256, 65536) || !whole(r.guests, 0, r.slots)) return {};
  const free = r.slots - r.guests, ramGb = round1(r.slots * r.memoryMiB / 1024);
  const out = { gpu: false, guests: r.guests, slots: r.slots, nodeVcpus: r.slots * r.cpus, nodeRamGb: ramGb,
    cpuShareFree: Math.round(free / r.slots * 10000) / 10000, vcpusFree: free * r.cpus, ramGbFree: round1(free * r.memoryMiB / 1024) };
  if (Number.isSafeInteger(r.cpuPricePerSec6) && r.cpuPricePerSec6 > 0 && r.cpuPricePerSec6 <= 1e9) out.askCpuPricePerSec6 = r.cpuPricePerSec6;
  // measured at start, every offered vCPU at once: the whole offer's figure, and the unleased slots' share of it
  const c = computeOf(r.compute);
  if (c) { out.nodeGflops = c.gflops; out.cpuGflopsFree = round1(c.gflops * free / r.slots); out.computeMeasure = { source: "measured", gflops: c.gflops, perVcpu: c.perVcpu, copies: c.copies }; }
  // the cards: the largest share one card has left (a share never spans cards), the VRAM left on all of them
  const g = gpuOf(r.gpu);
  if (g) {
    const freeMilli = g.cards.map((_, i) => 1000 - g.usedMilli[i]), total = g.usedMilli.reduce((a, m) => a + m, 0);
    const vramGb = round1(g.cards.reduce((a, v) => a + v, 0) / 1024), vramFreeGb = round1(g.cards.reduce((a, v, i) => a + v * freeMilli[i] / 1000, 0) / 1024);
    Object.assign(out, { cards: g.cards.length, cardVramGb: round1(Math.min(...g.cards) / 1024),
      gpuShareFree: Math.max(...freeMilli) / 1000, usedGpuShare: Math.round(total / g.cards.length) / 1000, vramFreeGb, gpuPool: "shares",
      // the pool as one block: its share free is the VRAM left of all of it (a card's own largest share is gpuShareFree)
      shielded: { available: true, pooled: true, cardCount: g.cards.length, vramGb, vramBudgetGb: vramGb, vramFreeGb,
        vramReservedGb: round1(vramGb - vramFreeGb), gpuShareFree: vramGb > 0 ? Math.round(vramFreeGb / vramGb * 1000) / 1000 : 0, device: g.device || "GPU" } });
    if (g.pricePerSec6) out.askShieldedPricePerSec6 = g.pricePerSec6;
  }
  // the operator opened this host to other owners (a relay with the Linux host tenant lane on reads it; it only narrows)
  out.scope = r.scope === "market" ? "market" : "owner-only";
  return out;
}

/** The same from the file's text; unreadable text is {}. */
export function availabilityFromText(text) { try { return availabilityOf(JSON.parse(text)); } catch { return {}; } }
