// linux/host/host-capacity.mjs - what this host offers to apps, as its /availability says it.
//
// A Linux host runs each app as a whole VM of one size, in a fixed number of slots: the owner's choice in apps.conf
// (slots, cpus, memory-mib). That is the capacity it reports, in the fields every other host's /availability uses, so
// the host list reads it like any other row: the whole offer (nodeVcpus, nodeRamGb), what is not leased
// (cpuShareFree, vcpusFree, ramGbFree), the guests running, and the price the registry holds for the whole offer
// (askCpuPricePerSec6: the ledger charges a deployment its share of that). No compute figure: nothing here measures
// one, and an unmeasured GFLOPS would read as a measurement.
//
// The lease service knows these and leaves them in /run/enclave/capacity.json; the tunnel agent, which answers the
// relay, reads that file. It is this host's own word, like every availability figure, and the agent passes on only
// bounded numbers. No dependencies: the agent imports this file as it is.

const whole = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const round1 = (v) => Math.round(v * 10) / 10;

/** The record the lease service writes: its settings, the guests it runs, the registry's price for the whole offer. */
export function capacityRecord({ slots, cpus, memoryMiB, scope }, guests, cpuPricePerSec6 = null) {
  if (!whole(slots, 1, 16) || !whole(cpus, 1, 64) || !whole(memoryMiB, 256, 65536)) throw new Error("capacity: settings out of range");
  const g = whole(guests, 0, slots) ? guests : Math.min(Math.max(0, Math.trunc(Number(guests) || 0)), slots);
  const price = Number(cpuPricePerSec6);
  // scope: whose deployments the operator takes (apps.conf scope): "market" only when set so, anything else owner-only
  return { slots, cpus, memoryMiB, guests: g, cpuPricePerSec6: Number.isSafeInteger(price) && price > 0 ? price : null, scope: scope === "market" ? "market" : "owner-only" };
}

/** The /availability fields of a record (as read back from the file), or {} for anything that is not one. */
export function availabilityOf(record) {
  const r = record || {};
  if (!whole(r.slots, 1, 16) || !whole(r.cpus, 1, 64) || !whole(r.memoryMiB, 256, 65536) || !whole(r.guests, 0, r.slots)) return {};
  const free = r.slots - r.guests, ramGb = round1(r.slots * r.memoryMiB / 1024);
  const out = { gpu: false, guests: r.guests, slots: r.slots, nodeVcpus: r.slots * r.cpus, nodeRamGb: ramGb,
    cpuShareFree: Math.round(free / r.slots * 10000) / 10000, vcpusFree: free * r.cpus, ramGbFree: round1(free * r.memoryMiB / 1024) };
  if (Number.isSafeInteger(r.cpuPricePerSec6) && r.cpuPricePerSec6 > 0 && r.cpuPricePerSec6 <= 1e9) out.askCpuPricePerSec6 = r.cpuPricePerSec6;
  // the operator opened this host to other owners (a relay with the Linux host tenant lane on reads it; it only narrows)
  out.scope = r.scope === "market" ? "market" : "owner-only";
  return out;
}

/** The same from the file's text; unreadable text is {}. */
export function availabilityFromText(text) { try { return availabilityOf(JSON.parse(text)); } catch { return {}; } }
