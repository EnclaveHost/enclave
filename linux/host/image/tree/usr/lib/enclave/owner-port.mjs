// /usr/lib/enclave/owner-port.mjs - the owner port's wire format and the rules for an owner launch
// (docs/design/linux-shield-local-run.md). The machine owner's system reaches hostd through one virtio serial port,
// "enclave.owner": a single byte stream that outlives any one program in that system, so every message is framed and
// a reader that loses its place finds it again.
//
//   frame    "ENO1" | u32 big-endian header length | header (JSON) | u32 big-endian payload length | payload
//   reader   skips to the next "ENO1" when bytes are not a frame; a frame that stops arriving for IDLE_MS is dropped
//            (a program in the owner's system that died mid-upload must not leave the next one's bytes swallowed)
//
// An owner launch: the owner's own app guest, never a lease. It is reported with a zero deployment (no tenant's
// deployment is zero), reached over vsock through relays that check the peer (cmd/vsockrelay), and its model volumes
// are the owner's NBD exports, read-only and verified by the guest under roots in its measured command line.
export const MAGIC = Buffer.from("ENO1"), IDLE_MS = 2000;
export const MAX_HEADER = 64 * 1024, MAX_PAYLOAD = 4 * 1024 * 1024;
export const OWNER_CID = 3;                      // the owner's system's vsock CID (owner-guest.sh)
export const FILES = ["kernel", "initrd", "cmdline"];
export const MAX_FILE = { kernel: 64 * 2 ** 20, initrd: 4096 * 2 ** 20, cmdline: 4096 };   // (not <<: 4096 << 20 is 0 in 32 bits)
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/, SERIAL = /^mv[0-9a-f]{18}$/;

export function encodeFrame(header, payload = Buffer.alloc(0)) {
  const h = Buffer.from(JSON.stringify(header), "utf8");
  if (h.length > MAX_HEADER || payload.length > MAX_PAYLOAD) throw new Error("frame too large");
  const n = Buffer.alloc(4), m = Buffer.alloc(4); n.writeUInt32BE(h.length); m.writeUInt32BE(payload.length);
  return Buffer.concat([MAGIC, n, h, m, payload]);
}

// FrameReader: push() bytes as they come, get back the whole frames in them. idle() drops a frame left half-read.
export class FrameReader {
  constructor() { this.buf = Buffer.alloc(0); this.dropped = 0; }
  idle() { if (this.buf.length) { this.dropped += this.buf.length; this.buf = Buffer.alloc(0); } }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out = [];
    for (;;) {
      const at = this.buf.indexOf(MAGIC);
      if (at < 0) {   // keep at most the 3 bytes that could start a magic
        const keep = Math.min(3, this.buf.length); this.dropped += this.buf.length - keep; this.buf = this.buf.subarray(this.buf.length - keep); return out;
      }
      if (at > 0) { this.dropped += at; this.buf = this.buf.subarray(at); }
      if (this.buf.length < 8) return out;
      const hl = this.buf.readUInt32BE(4);
      if (hl > MAX_HEADER) { this.dropped += 4; this.buf = this.buf.subarray(4); continue; }
      if (this.buf.length < 8 + hl + 4) return out;
      const pl = this.buf.readUInt32BE(8 + hl);
      if (pl > MAX_PAYLOAD) { this.dropped += 4; this.buf = this.buf.subarray(4); continue; }
      if (this.buf.length < 12 + hl + pl) return out;
      let header;
      try { header = JSON.parse(this.buf.subarray(8, 8 + hl).toString("utf8")); } catch { header = null; }
      const payload = Buffer.from(this.buf.subarray(12 + hl, 12 + hl + pl));
      this.buf = this.buf.subarray(12 + hl + pl);
      if (header && typeof header === "object" && !Array.isArray(header)) out.push({ header, payload });
      else { this.dropped += 12 + hl + pl; }
    }
  }
}

// GPU SHARES (hostd.mjs gpuShare): a leased guest that booked a share of card N dials the host's vsock GPU_SHARE_PORT,
// and the host's share switch (vsockrelay -share) sends it to GPU_CARD_PORT_BASE + N on the owner's system, where that
// card's Shield worker listens (linux/host/owner-gpu-workers.sh). An owner launch never uses these ports.
export const GPU_SHARE_PORT = 9720, GPU_CARD_PORT_BASE = 9730, GPU_MAX_CARDS = 16;
const gpuReserved = (v) => v === GPU_SHARE_PORT || (v >= GPU_CARD_PORT_BASE && v < GPU_CARD_PORT_BASE + GPU_MAX_CARDS);
const port = (v, what, lo = 1024) => {
  if (!Number.isInteger(v) || v < lo || v > 65535 || v === 9501 || v === 9502 || gpuReserved(v))
    throw new Error(`${what}: a vsock port ${lo} to 65535, never 9501/9502 (production Shield workers) or ${GPU_SHARE_PORT} and ${GPU_CARD_PORT_BASE}-${GPU_CARD_PORT_BASE + GPU_MAX_CARDS - 1} (GPU shares)`);
  return v;
};

/** A guest's gpu-share file: "CARD MILLI VRAM_MIB", or null for anything else. */
export function parseGpuShare(text) {
  const m = /^([0-9]{1,2}) ([0-9]{1,4}) ([0-9]{1,7})\n?$/.exec(String(text || ""));
  if (!m) return null;
  const card = Number(m[1]), milli = Number(m[2]), vramMiB = Number(m[3]);
  return card < GPU_MAX_CARDS && milli >= 1 && milli <= 1000 && vramMiB >= 1 ? { card, milli, vramMiB } : null;
}
/** The share switch's table: one "CID PORT" line per running guest that holds a share. */
export const gpuShareTable = (shares) => shares.map(({ cid, card }) => `${cid} ${GPU_CARD_PORT_BASE + card}\n`).join("");

// validateSpec: what the owner asked for, checked and normalised. `nproc` caps the vCPUs, `maxMiB` the memory.
export function validateSpec(spec, { nproc = 64, maxMiB = 65536 } = {}) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("the spec is a JSON object");
  const mem = spec.memoryMiB, cpus = spec.cpus;
  if (!Number.isInteger(mem) || mem < 256 || mem > maxMiB) throw new Error(`memoryMiB: 256 to ${maxMiB}`);
  if (!Number.isInteger(cpus) || cpus < 1 || cpus > nproc) throw new Error(`cpus: 1 to ${nproc}`);
  const front = port(spec.frontPort, "frontPort");
  const routes = spec.routes ?? [];
  if (!Array.isArray(routes) || routes.length > 16) throw new Error("routes: at most 16 vsock ports");
  routes.forEach((p, i) => port(p, `routes[${i}]`));
  const volumes = spec.volumes ?? [];
  if (!Array.isArray(volumes) || volumes.length > 8) throw new Error("volumes: at most 8");
  const vols = volumes.map((v, i) => {
    if (!v || !SERIAL.test(v.serial || "")) throw new Error(`volumes[${i}].serial: mv and 18 hex digits (its verity root)`);
    return { serial: v.serial, port: port(v.port, `volumes[${i}].port`) };
  });
  const all = [front, ...routes, ...vols.map((v) => v.port)];
  if (new Set(all).size !== all.length) throw new Error("every port is used once");
  if (new Set(vols.map((v) => v.serial)).size !== vols.length) throw new Error("every volume once");
  return { memoryMiB: mem, cpus, frontPort: front, routes: [...routes], volumes: vols };
}

export const checkName = (name) => { if (!NAME.test(name || "")) throw new Error("a name is 1-32 of a-z, 0-9 and -, starting with a letter or digit"); return name; };

// the relays one owner launch needs (cmd/vsockrelay): the owner's system to the guest's front, the guest's routes to
// the owner's system, and each volume's NBD socket (opened by the guest's QEMU) to the owner's export
export function relayArgs(spec, { cid, dir, ownerCid = OWNER_CID }) {
  const a = ["-relay", `vsock:${spec.frontPort}@${ownerCid}=vsock:${cid}:443`];
  for (const p of spec.routes) a.push("-relay", `vsock:${p}@${cid}=vsock:${ownerCid}:${p}`);
  for (const v of spec.volumes) a.push("-relay", `unix:${dir}/${v.serial}.nbd=vsock:${ownerCid}:${v.port}`);
  return a;
}

// the guest's QEMU arguments beyond what every guest gets: its vsock device and its volumes, each a read-only
// virtio disk carrying the serial the guest's init looks for (mv + 18 hex of its pinned verity root)
export function ownerQemuArgs(spec, { cid, dir }) {
  const a = ["-device", `vhost-vsock-pci,guest-cid=${cid}`];
  for (const v of spec.volumes)
    a.push("-blockdev", `driver=nbd,node-name=${v.serial},server.type=unix,server.path=${dir}/${v.serial}.nbd,read-only=on`,
           "-device", `virtio-blk-pci,drive=${v.serial},serial=${v.serial}`);
  return a;
}
