// cli/linuxhost-local.mjs - `enclave run` on a Linux Shield host (docs/design/linux-shield-local-run.md, candidate).
// The machine owner's system is a guest of the host image; only the image's host service (hostd) may start an attested
// guest. This module is the owner's side of that: the owner port (a virtio serial port, framing in
// linux/host/image/tree/usr/lib/enclave/owner-port.mjs), the host's own attach checked through it, and the verdict on an
// app guest's report under the key of the host boot that check authenticated.
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { FrameReader, encodeFrame, IDLE_MS, MAX_PAYLOAD } from '../linux/host/image/tree/usr/lib/enclave/owner-port.mjs';

export const OWNER_PORT = '/dev/virtio-ports/enclave.owner';
export const HOST_CID = 2;   // what the owner's system dials for the host's relays (the host's vsock CID)
export const LINUXHOST_GUEST_FORMAT = 'linux-host-guest-domain-v1';
const sha256 = (...p) => { const h = createHash('sha256'); for (const x of p) h.update(x); return h.digest(); };

// Is this the owner's system on a Linux Shield host? (the image gives its owner guest the port; nothing else has it)
export const onLinuxShieldHost = (exists = fs.existsSync) => exists(OWNER_PORT);

// The owner port. One program at a time holds it (the device opens once). Opened, it first stays silent for longer
// than hostd's idle limit, so a frame a previous program left half-sent is dropped there, and whatever arrives in
// that time (answers to a program that died) is discarded here. Then requests are answered in order, by id.
export class OwnerPort {
  // The device is read without blocking, polled while open: a blocking read left in node's thread pool would keep the
  // device open after close() (the next program, or this one's next open, would find it held), since nothing answers
  // it until hostd next writes. Frames are written whole, one after another, through a queue.
  constructor(fd) {
    this.fd = fd; this.rd = new FrameReader(); this.next = 1; this.waiting = new Map(); this.draining = true; this.closed = false;
    this.buf = Buffer.alloc(1 << 20); this.writes = []; this.writing = false;
    this.poll();
  }
  frames(b) {
    for (const f of this.rd.push(b)) {
      if (this.draining) continue;
      const w = this.waiting.get(f.header.id); if (!w) continue;
      this.waiting.delete(f.header.id); clearTimeout(w.timer);
      if (f.header.ok) w.ok(f); else w.no(new Error(`host: ${f.header.error || 'refused'}`));
    }
  }
  fail(e) { for (const w of this.waiting.values()) { clearTimeout(w.timer); w.no(e); } this.waiting.clear(); }
  poll() {
    if (this.closed) return;
    fs.read(this.fd, this.buf, 0, this.buf.length, null, (e, n) => {
      if (this.closed) return;
      if (e && e.code !== 'EAGAIN' && e.code !== 'EWOULDBLOCK') { this.fail(e); return; }
      if (!e && n > 0) { this.frames(Buffer.from(this.buf.subarray(0, n))); setImmediate(() => this.poll()); return; }
      setTimeout(() => this.poll(), 10).unref();
    });
  }
  send(frame) {
    return new Promise((ok, no) => { this.writes.push({ frame, at: 0, ok, no }); this.pump(); });
  }
  pump() {
    if (this.writing) return;
    const w = this.writes[0]; if (!w) return;
    if (this.closed) { this.writes.shift(); w.no(new Error('the owner port is closed')); return this.pump(); }
    this.writing = true;
    fs.write(this.fd, w.frame, w.at, w.frame.length - w.at, null, (e, n) => {
      this.writing = false;
      if (e && e.code !== 'EAGAIN' && e.code !== 'EWOULDBLOCK') { this.writes.shift(); w.no(e); return this.pump(); }
      if (!e) w.at += n;
      if (w.at >= w.frame.length) { this.writes.shift(); w.ok(); return this.pump(); }
      setTimeout(() => this.pump(), e ? 5 : 0);
    });
  }
  static async open(dev = OWNER_PORT, { drainMs = IDLE_MS + 600 } = {}) {
    let fd;
    try { fd = fs.openSync(dev, fs.constants.O_RDWR | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY); }
    catch (e) { throw new Error(e.code === 'EBUSY' ? `${dev} is held by another program (one enclave command at a time)` : `${dev}: ${e.message}`); }
    const p = new OwnerPort(fd);
    await new Promise((r) => setTimeout(r, drainMs));
    p.draining = false;
    return p;
  }
  request(header, payload = Buffer.alloc(0), { timeoutMs = 120000 } = {}) {
    if (this.closed) return Promise.reject(new Error('the owner port is closed'));
    const id = this.next++;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => { this.waiting.delete(id); no(new Error(`host: no answer to ${header.op} in ${timeoutMs / 1000} s`)); }, timeoutMs);
      this.waiting.set(id, { ok, no, timer });
      const frame = encodeFrame({ ...header, id }, payload);
      this.send(frame).catch((e) => { clearTimeout(timer); this.waiting.delete(id); no(e); });
    });
  }
  async op(header, payload, opts) { return (await this.request(header, payload, opts)).header; }
  // a file in chunks the frame allows, each with its offset; the host answers the last with the sha256 of what it holds
  async put(name, file, bytes, log = () => {}) {
    const CH = MAX_PAYLOAD - 64 * 1024;
    let r = null;
    for (let off = 0; off < bytes.length || off === 0; off += CH) {
      const part = bytes.subarray(off, Math.min(off + CH, bytes.length)), last = off + CH >= bytes.length;
      r = await this.op({ op: 'put', name, file, offset: off, last }, part);
      if (bytes.length > 64 << 20 && (off / CH) % 32 === 0) log(`  ${file}: ${Math.round(off / 2 ** 20)} of ${Math.round(bytes.length / 2 ** 20)} MiB`);
      if (last) break;
    }
    const want = sha256(bytes).toString('hex');
    if (r?.sha256 !== want) throw new Error(`the host holds another ${file} than was sent (${r?.sha256?.slice(0, 12)}…, not ${want.slice(0, 12)}…)`);
    return want;
  }
  close() { if (this.closed) return; this.closed = true; this.fail(new Error('the owner port is closed')); try { fs.closeSync(this.fd); } catch {} }
}

// The host's own attach, judged here for a nonce of this program's (relay/linuxhost-verify.mjs, the same checks a relay
// makes): the EK chains to a pinned TPM root and the credential was activated by that TPM, the quote over this nonce
// covers the boot PCRs, the image the firmware booted is one the owner pinned (images: "digest[:kernel digest]"), and
// PCR 15 is the one extension of the host key. -> { hostKey (32 bytes), verdict }; throws when it does not hold.
export async function verifyHost(port, { images, ekRoots = null, log = () => {} } = {}) {
  if (!Array.isArray(images) || !images.length) throw new Error('no Linux host image digest is pinned: pass --host-image DIGEST[:KERNEL] (the digest the image build printed)');
  const [{ makeCredential, ekPublicFrom }, { tpmNameOf }, { VBS_DEFAULT_EK_ROOTS }, { verifyLinuxHostEvidence }, E] = await Promise.all([
    import('../relay/vbs-credential.mjs'), import('../relay/vbs-verify.mjs'), import('../relay/vbs-policy.mjs'), import('../relay/linuxhost-verify.mjs'),
    import('../linux/host/linuxhost-evidence.mjs')]);
  let bootLog = null;
  const tpm = async (cmd) => {
    const [c, ...args] = cmd.split(' ');
    const r = await port.request({ op: 'tpm', cmd: c, args }, undefined, { timeoutMs: 90000 });
    if (c === 'log') bootLog = r.payload;
    return r.header.lines || {};
  };
  const nonce = randomBytes(32), transport = generateKeyPairSync('ed25519'), spki = transport.publicKey.export({ type: 'spki', format: 'der' });
  const keys = await E.linuxHostKeys(tpm);
  const ekCert = Buffer.from(keys.ek, 'base64'), aikName = tpmNameOf(Buffer.from(keys.aikPub, 'base64'));
  if (!aikName.equals(Buffer.from(keys.aikName, 'base64'))) throw new Error('the host\'s quoting key name is not 0x000B || sha256(its public key)');
  const credential = randomBytes(32);
  const { credentialBlob, secret } = makeCredential(ekPublicFrom(ekCert), aikName, credential);
  await tpm('log');   // fetched first: the frame reads it before the quote, as the relay's replay requires
  const frame = await E.buildLinuxHostFrame({ nonce, credentialBlob, secret, spki, privateKey: transport.privateKey, tpm, readLog: () => bootLog,
    statement: { stated: true, ownerLocalRun: true } });
  const verdict = verifyLinuxHostEvidence({ evidence: JSON.parse(Buffer.from(frame.rad.body, 'base64').toString('utf8')), nonce, transportKeySpki: spki,
    expectedCredential: credential, mintedFor: { ekCert, aikName } }, { ekRoots: fs.readFileSync(ekRoots || VBS_DEFAULT_EK_ROOTS, 'utf8'), images });
  if (!verdict.admissible) throw new Error(`this Linux host's attach does not hold: ${verdict.reasons.join('; ')}`);
  const hostKey = Buffer.from(verdict.boot.hostKey, 'hex');
  log(`host verified: image ${verdict.boot.image?.slice?.(0, 16) ?? '?'}…, host key ${sha256(hostKey).toString('hex').slice(0, 16)}… on PCR 15`);
  return { hostKey, verdict };
}

// launchDigest: what hostd will report for these bytes (relay/linuxhost-report.mjs), computed before they are sent
export async function launchDigest(kernel, initrd, cmdline) {
  const { linuxHostLaunchDigest } = await import('../relay/linuxhost-report.mjs');
  return linuxHostLaunchDigest({ kernelSha256: sha256(kernel), initrdSha256: sha256(initrd), cmdlineSha256: sha256(Buffer.from(cmdline, 'utf8')) }).toString('hex');
}

// The verdict on an owner guest's attestation document: the host's report under the key of the boot verifyHost
// authenticated (never a key the document names), for the launch this machine predicted, with no deployment (an owner
// launch is no lease), carrying this connection's binding and the expected AppID, the runtime judged as on SNP.
export async function linuxHostGuestVerifier({ hostKey, launch, appSha }) {
  if (!Buffer.isBuffer(hostKey) || hostKey.length !== 32) throw new Error('no authenticated host key');
  if (!/^[0-9a-f]{64}$/.test(launch || '') || !/^[0-9a-f]{64}$/.test(appSha || '')) throw new Error('the expected launch digest and AppID are 64 hex digits');
  const [{ verifyLinuxHostReport }, { checkRuntime }, { bind1 }] = await Promise.all([import('../relay/linuxhost-report.mjs'),
    import('../isolation/m2/judge.mjs'), import('../isolation/contract/runtime.mjs')]);
  return async (doc, spki, nonce) => {
    const no = (reason) => ({ ok: false, format: doc?.format, reason });
    if (doc?.format !== LINUXHOST_GUEST_FORMAT || typeof doc.report !== 'string') return no('not a Linux Shield host guest\'s report');
    const r = verifyLinuxHostReport(Buffer.from(doc.report, 'base64'), hostKey);
    if (!r.ok) return no(`the host's report: ${r.reason}`);
    if (r.launch !== launch) return no(`launch ${r.launch.slice(0, 16)}… is not the one built here (${launch.slice(0, 16)}…)`);
    if (!/^0{64}$/.test(r.deployment)) return no('the host launched this guest for a deployment: it is not the owner\'s local run');
    if (r.data.subarray(32, 64).toString('hex') !== appSha) return no('report_data[32:64] does not name the expected app');
    const rt = checkRuntime(doc, spki, nonce, {});
    if (!rt.ok) return no(rt.reasons.at(-1));
    const want = rt.binding ?? bind1(spki, nonce);
    if (!r.data.subarray(0, 32).equals(Buffer.from(want))) return no('the report does not bind this connection\'s key and nonce');
    return { ok: true, format: doc.format, measurement: r.launch, reason: 'host-attested: the host is not excluded on this tier' };
  };
}
