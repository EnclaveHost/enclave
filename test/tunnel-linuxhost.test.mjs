// A Linux host without a confidential processor attaching to the relay's tunnel hub ("linux-tpm-host/v1", mode
// "linux-host"): the hub's own handshake against a synthetic TPM world. docs/design/linux-shield-host.md, stage 4.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomBytes, sign as edSign } from "node:crypto";
import WebSocket from "ws";
import { createTunnelHub } from "../relay/tunnel.js";
import { activateCredential } from "../relay/vbs-credential.mjs";
import { LINUXHOST_FORMAT, LINUXHOST_QUOTE_PCRS, linuxHostBinding, linuxHostKeyPcr } from "../relay/linuxhost-verify.mjs";
import { HVNODE_FORMAT } from "../relay/hvnode-verify.mjs";
import { haveOpenssl, tmpdir, makeVbsWorld, buildQuote } from "./fixtures/vbs-synthetic.mjs";

const sha = (...p) => { const h = createHash("sha256"); for (const x of p) h.update(x); return h.digest(); };
const b64 = (b) => Buffer.from(b).toString("base64"), u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }, u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const EFI_GLOBAL = Buffer.from("61dfe48bca93d211aa0d00e098032b8c", "hex");
const IMAGE = sha("a host image"), KERNEL = sha("its kernel"), HOSTKEY = randomBytes(32);
// the firmware log of a direct boot of one unified image with Secure Boot on (or off)
function log({ secureBoot = 1, image = IMAGE } = {}) {
  const events = [], ev = (pcr, type, data, digest = sha(data)) => events.push({ pcr, type, data, digest });
  ev(0, 8, Buffer.from("firmware"));
  ev(7, 0x80000001, Buffer.concat([EFI_GLOBAL, u64le(10), u64le(1), Buffer.from("SecureBoot", "utf16le"), Buffer.from([secureBoot])]));
  ev(4, 0x80000007, Buffer.from("Calling EFI Application from Boot Option"));
  for (const p of [0, 4, 7]) ev(p, 4, Buffer.alloc(4, 0));
  ev(4, 0x80000003, Buffer.from("device path"), image); ev(4, 0x80000003, Buffer.from("kernel"), KERNEL);
  const hdr = Buffer.concat([Buffer.from("Spec ID Event03\0", "latin1"), u32le(0), Buffer.from([0, 2, 0, 2]), u32le(1), Buffer.from([0x0b, 0, 32, 0]), Buffer.from([0])]);
  const parts = [Buffer.concat([u32le(0), u32le(3), Buffer.alloc(20, 0), u32le(hdr.length), hdr])], pcrs = new Map();
  for (const x of events) { parts.push(Buffer.concat([u32le(x.pcr), u32le(x.type), u32le(1), Buffer.from([0x0b, 0]), x.digest, u32le(x.data.length)]), x.data); pcrs.set(x.pcr, sha(pcrs.get(x.pcr) || Buffer.alloc(32, 0), x.digest)); }
  pcrs.set(15, linuxHostKeyPcr(HOSTKEY));
  return { log: Buffer.concat(parts), pcrs };
}
const world = haveOpenssl ? makeVbsWorld(tmpdir("lh-hub-")) : null;
const servers = [];
after(() => { for (const s of servers) { try { s.closeAllConnections?.(); s.close(); } catch {} } });
async function hubWith(attest, extra = {}) {
  const hub = createTunnelHub({ attest, ...extra });
  const server = http.createServer((q, r) => { r.statusCode = 404; r.end(); });
  server.on("upgrade", (q, s, h) => hub.handleUpgrade(q, s, h));
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); servers.push(server);
  return { hub, url: `ws://127.0.0.1:${server.address().port}/v1/fleet-tunnel` };
}
const waitFor = async (fn, ms = 8000) => { const t = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t > ms) return null; await new Promise((r) => setTimeout(r, 15)); } };
// the host's side, as the image's agent runs it
async function attach(url, w, { name = "linux-host-1", format = LINUXHOST_FORMAT, logOpts = {}, keysFrame = "vbs-keys" } = {}) {
  const ws = new WebSocket(url, { headers: { "x-metal-name": name, "x-metal-attest": "1" } });
  const frames = []; ws.on("message", (d) => { try { frames.push(JSON.parse(d)); } catch {} }); ws.on("error", () => {});
  const chal = await waitFor(() => frames.find((f) => f.t === "challenge"));
  if (!chal) return { ok: false, reason: "no challenge", ws };
  ws.send(JSON.stringify({ t: keysFrame, ek: b64(w.ek.cert), ekChain: [b64(w.ca.inter)], aikPub: b64(w.aik.tpmtPublic), aikName: b64(w.aik.name) }));
  const cred = await waitFor(() => frames.find((f) => f.t === "vbs-credential" || f.t === "attest-result"));
  if (!cred || cred.t !== "vbs-credential") return { ok: false, reason: cred?.reason || "no credential", ws };
  const nonce = Buffer.from(chal.nonce, "base64"), statement = Buffer.from(JSON.stringify({ stated: true }));
  const credential = activateCredential(w.ek.privateKey, w.aik.name, Buffer.from(cred.credentialBlob, "base64"), Buffer.from(cred.secret, "base64"));
  const bound = linuxHostBinding(w.transport.spki, nonce, statement), L = log(logOpts);
  const Q = buildQuote({ aikPriv: w.aik.privateKey, aikName: w.aik.name, pcrs: L.pcrs, pcr0: w.pcr0, extraData: sha(bound), select: [...LINUXHOST_QUOTE_PCRS] });
  const body = { statement: b64(statement), signature: b64(edSign(null, bound, w.transport.privateKey)), log: b64(L.log), hostKey: b64(HOSTKEY),
                 quote: { attest: b64(Q.attest), sig: b64(Q.sig), aikPub: b64(w.aik.tpmtPublic) }, credential: b64(credential), ek: { cert: b64(w.ek.cert), chain: [b64(w.ca.inter)] }, pcr0: w.pcr0.toString("hex") };
  ws.send(JSON.stringify({ t: "attest", rad: { format, transportKey: b64(w.transport.spki), body: b64(Buffer.from(JSON.stringify(body))) } }));
  const res = await waitFor(() => frames.find((f) => f.t === "attest-result"));
  return { ok: !!res?.ok, reason: res?.reason, result: res, ws };
}
const listed = `${IMAGE.toString("hex")}:${KERNEL.toString("hex")}`;

test("a listed Linux host image attaches as mode linux-host and is listed as what it is", { skip: !haveOpenssl }, async () => {
  const { hub, url } = await hubWith({ linuxHost: { ekRoots: world.ca.bundlePem, images: [listed] } });
  const a = await attach(url, world);
  assert.equal(a.ok, true, a.reason);
  assert.equal(a.result.tier, "linux-host"); assert.equal(a.result.hostExcluded, false); assert.equal(a.result.measurement, IMAGE.toString("hex"));
  const row = hub.origins().find((r) => r.name === "linux-host-1");
  assert.equal(row.mode, "linux-host"); assert.equal(row.tier, "linux-host"); assert.equal(row.attach, "attestation");
  assert.deepEqual({ ...row.linuxHost, verifiedAt: "" }, { hostExcluded: false, tee: null, omissions: row.linuxHost.omissions, image: IMAGE.toString("hex"), hostKey: HOSTKEY.toString("hex"), secureBoot: true, verifiedAt: "" });
  assert.ok(row.linuxHost.omissions.length, "the row states what the attach does not pin");
  assert.equal(row.hvNode, undefined); assert.equal(row.attestedKeys, undefined);
  a.ws.close();
});

test("the Linux host attach is off unless the relay lists an image", { skip: !haveOpenssl }, async () => {
  for (const linuxHost of [undefined, { ekRoots: world.ca.bundlePem, images: [] }, { images: [listed] }]) {
    const { url } = await hubWith({ allowedMeasurements: ["ab".repeat(48)], ...(linuxHost ? { linuxHost } : {}) });
    const a = await attach(url, world);
    assert.equal(a.ok, false); assert.match(a.reason || "", /not enabled/);
    a.ws.close();
  }
});

test("refusals: an unlisted image, Secure Boot off, and the format is not interchangeable with the hv-node's", { skip: !haveOpenssl }, async () => {
  const { hub, url } = await hubWith({ linuxHost: { ekRoots: world.ca.bundlePem, images: [listed] } });
  const other = await attach(url, world, { name: "lh-other", logOpts: { image: sha("another image") } });
  assert.equal(other.ok, false); assert.match(other.reason, /one listed image/); other.ws.close();
  const off = await attach(url, world, { name: "lh-sb-off", logOpts: { secureBoot: 0 } });
  assert.equal(off.ok, false); assert.match(off.reason, /Secure Boot on/); off.ws.close();
  // the same evidence under the hv-node's format name: that attach is not enabled here, and where it is its verifier reads Windows records
  const asHv = await attach(url, world, { name: "lh-as-hv", format: HVNODE_FORMAT });
  assert.equal(asHv.ok, false); asHv.ws.close();
  assert.equal(hub.origins().length, 0, "nothing refused is listed");
});
