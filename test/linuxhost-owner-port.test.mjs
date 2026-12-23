// The Linux host image's owner port (linux/host/image/tree/usr/lib/enclave/owner-port.mjs,
// docs/design/linux-shield-local-run.md): the framing that survives a program in the owner's system dying mid-message,
// and the rules for an owner launch (ports, volumes, the relays and the guest's devices).
//   run: node --test test/linuxhost-owner-port.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { FrameReader, encodeFrame, validateSpec, relayArgs, ownerQemuArgs, checkName, OWNER_CID, MAX_PAYLOAD } from "../linux/host/image/tree/usr/lib/enclave/owner-port.mjs";

const spec = { memoryMiB: 49152, cpus: 12, frontPort: 20443, routes: [21001, 21002], volumes: [{ serial: "mv0123456789abcdef01", port: 22001 }] };

test("frames round-trip, whole or a byte at a time", () => {
  const a = encodeFrame({ op: "hello", id: 1 }), b = encodeFrame({ op: "put", id: 2 }, Buffer.from("kernel bytes ENO1 inside"));
  const r = new FrameReader();
  const got = r.push(Buffer.concat([a, b]));
  assert.deepEqual(got.map((f) => f.header.id), [1, 2]);
  assert.equal(got[1].payload.toString(), "kernel bytes ENO1 inside");
  const r2 = new FrameReader(), all = Buffer.concat([a, b]), out = [];
  for (const byte of all) out.push(...r2.push(Buffer.from([byte])));
  assert.deepEqual(out.map((f) => f.header.op), ["hello", "put"]);
  assert.equal(r2.dropped, 0);
});

test("garbage before a frame is skipped, and a half frame is dropped when the stream goes idle", () => {
  const r = new FrameReader();
  assert.deepEqual(r.push(Buffer.from("leftover reply bytes from a program that died")), []);
  const f = r.push(encodeFrame({ op: "hello", id: 7 }));
  assert.equal(f.length, 1); assert.equal(f[0].header.id, 7);
  // an upload that stopped halfway: the idle timer drops it, so the next program's first frame is read whole
  const half = encodeFrame({ op: "put", id: 8 }, Buffer.alloc(1000, 1)).subarray(0, 500);
  assert.deepEqual(r.push(half), []);
  r.idle();
  const next = r.push(encodeFrame({ op: "hello", id: 9 }));
  assert.deepEqual(next.map((x) => x.header.id), [9]);
});

test("a frame whose header is not a JSON object is dropped, and the reader carries on", () => {
  const bad = Buffer.concat([Buffer.from("ENO1"), Buffer.from([0, 0, 0, 3]), Buffer.from("[1]"), Buffer.from([0, 0, 0, 0])]);
  const r = new FrameReader();
  assert.deepEqual(r.push(Buffer.concat([bad, encodeFrame({ op: "list", id: 3 })])).map((x) => x.header.id), [3]);
});

test("oversized frames are refused when written and skipped when read", () => {
  assert.throws(() => encodeFrame({ op: "put" }, Buffer.alloc(MAX_PAYLOAD + 1)));
  const huge = Buffer.concat([Buffer.from("ENO1"), Buffer.from([0xff, 0xff, 0xff, 0xff])]);
  const r = new FrameReader();
  assert.deepEqual(r.push(Buffer.concat([huge, encodeFrame({ op: "hello", id: 4 })])).map((x) => x.header.id), [4]);
});

test("a spec is checked: memory, vCPUs, ports never reused or production, volumes by verity serial", () => {
  assert.deepEqual(validateSpec(spec, { nproc: 16 }), spec);
  const bad = [
    { ...spec, memoryMiB: 128 }, { ...spec, memoryMiB: 70000 }, { ...spec, cpus: 0 }, { ...spec, cpus: 17 },
    { ...spec, frontPort: 9501 }, { ...spec, frontPort: 80 }, { ...spec, routes: [9502] }, { ...spec, routes: [20443] },
    { ...spec, routes: Array.from({ length: 17 }, (_, i) => 30000 + i) },
    { ...spec, volumes: [{ serial: "mvXYZ", port: 22001 }] }, { ...spec, volumes: [{ serial: "mv0123456789abcdef01", port: 21001 }] },
    { ...spec, volumes: [{ serial: "mv0123456789abcdef01", port: 22001 }, { serial: "mv0123456789abcdef01", port: 22002 }] },
    null, [], "x",
  ];
  for (const s of bad) assert.throws(() => validateSpec(s, { nproc: 16 }), undefined, JSON.stringify(s));
});

test("the relays: only the owner reaches the front, only the guest reaches its routes, volumes go to the owner's exports", () => {
  const a = relayArgs(spec, { cid: 100, dir: "/run/enclave/owner/eyesoff" });
  assert.deepEqual(a, ["-relay", `vsock:20443@${OWNER_CID}=vsock:100:443`,
    "-relay", `vsock:21001@100=vsock:${OWNER_CID}:21001`, "-relay", `vsock:21002@100=vsock:${OWNER_CID}:21002`,
    "-relay", `unix:/run/enclave/owner/eyesoff/mv0123456789abcdef01.nbd=vsock:${OWNER_CID}:22001`]);
});

test("the guest gets its own vsock CID and its volumes as read-only disks with their serials", () => {
  const q = ownerQemuArgs(spec, { cid: 100, dir: "/d" });
  assert.deepEqual(q.slice(0, 2), ["-device", "vhost-vsock-pci,guest-cid=100"]);
  assert.ok(q.includes("driver=nbd,node-name=mv0123456789abcdef01,server.type=unix,server.path=/d/mv0123456789abcdef01.nbd,read-only=on"));
  assert.ok(q.includes("virtio-blk-pci,drive=mv0123456789abcdef01,serial=mv0123456789abcdef01"));
  assert.ok(!q.some((x) => /netdev|hostfwd|user,/.test(x)), "an owner guest has no network");
});

test("names", () => {
  assert.equal(checkName("eyesoff-ai"), "eyesoff-ai");
  for (const n of ["", "-x", "A", "a/b", "a".repeat(33), "../x"]) assert.throws(() => checkName(n));
});

test("GPU shares: a guest's share file is CARD MILLI VRAM_MIB, the switch's table sends each guest to its card's worker port, and owner launches never use those ports", async () => {
  const { parseGpuShare, gpuShareTable, validateSpec, GPU_SHARE_PORT, GPU_CARD_PORT_BASE } = await import("../linux/host/image/tree/usr/lib/enclave/owner-port.mjs");
  assert.deepEqual(parseGpuShare("3 500 8184\n"), { card: 3, milli: 500, vramMiB: 8184 });
  for (const bad of ["", "3 500", "16 500 8184", "3 0 8184", "3 1001 8184", "3 500 0", "-1 500 8184", "3 500 8184 extra", "3  500 8184"]) assert.equal(parseGpuShare(bad), null, JSON.stringify(bad));
  assert.equal(gpuShareTable([{ cid: 100, card: 0 }, { cid: 101, card: 9 }]), `100 ${GPU_CARD_PORT_BASE}\n101 ${GPU_CARD_PORT_BASE + 9}\n`);
  const spec = { memoryMiB: 1024, cpus: 2, frontPort: 20443, routes: [], volumes: [] };
  assert.doesNotThrow(() => validateSpec(spec));
  for (const p of [GPU_SHARE_PORT, GPU_CARD_PORT_BASE, GPU_CARD_PORT_BASE + 15])
    assert.throws(() => validateSpec({ ...spec, routes: [p] }), /GPU shares/, String(p));
  assert.doesNotThrow(() => validateSpec({ ...spec, routes: [GPU_CARD_PORT_BASE + 16] }));
});
