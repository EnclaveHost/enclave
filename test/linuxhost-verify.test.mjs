// relay/linuxhost-verify.mjs, a Linux host's attach evidence "linux-tpm-host/v1" (docs/design/linux-shield-host.md), on
// SYNTHETIC worlds (test/fixtures/vbs-synthetic.mjs: our own TPM CA, EK and AK): the full transcript, possession, and
// every refusal of the boot policy. The format is not admitted by any relay; a real session against the NucBox's TPM
// is run by hand with linux/host/lab-attach.mjs and is recorded in the design note, not here.
//   run: node --test test/linuxhost-verify.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash, sign as cryptoSign, generateKeyPairSync } from "node:crypto";
import { verifyLinuxHostEvidence, linuxHostBinding, LINUXHOST_FORMAT, LINUXHOST_BIND_DOMAIN, LINUXHOST_QUOTE_PCRS, LINUXHOST_QUOTE_PCRS_WITH_ROMS, LINUXHOST_OMISSIONS, linuxHostKeyPcr } from "../relay/linuxhost-verify.mjs";
import { hvNodeBinding } from "../relay/hvnode-verify.mjs";
import { signLinuxHostReport, linuxHostLaunchDigest } from "../relay/linuxhost-report.mjs";
import { verifyLinuxHostVmProof, linuxHostVmUserData, LINUXHOST_VM_FORMAT } from "../network/linuxhost-vm-app.mjs";
import https from "node:https";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { probeGuest } from "../network/guest-probe.mjs";
import { LinuxHostProof } from "../network/linuxhost-host-proof.mjs";
import { activateCredential } from "../relay/vbs-credential.mjs";
import { SnpVmIngress, snpVmExpectation } from "../network/snp-vm-app.mjs";
import { haveOpenssl, tmpdir, makeVbsWorld, buildQuote } from "./fixtures/vbs-synthetic.mjs";
import { linuxHostBinding as nodeBinding, parseToolOutput, LINUX_HOST_FORMAT, LINUX_HOST_BIND_DOMAIN } from "../linux/host/linuxhost-evidence.mjs";

const sha = (...p) => { const h = createHash("sha256"); for (const x of p) h.update(x); return h.digest(); };
const b64 = (b) => Buffer.from(b).toString("base64");
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const EFI_GLOBAL = Buffer.from("61dfe48bca93d211aa0d00e098032b8c", "hex");
const EV_ACTION = 0x80000007, EV_APP = 0x80000003, EV_VAR = 0x80000001, EV_SEP = 4, EV_IPL = 0xd, EV_TAG = 6;
const IMAGE = sha("a synthetic unified kernel image");
const fails = (r, re) => r.checks.some((c) => re.test(c.name) && !c.ok);

// A firmware log as a direct boot of one unified image leaves it. `extra` appends events; `secureBoot` and `apps` bend it.
function linuxLog({ secureBoot = 1, apps = [IMAGE], extra = [], kernelRecords = true } = {}) {
  const events = [];
  const ev = (pcr, type, data, digest = sha(data)) => events.push({ pcr, type, data, digest });
  ev(0, 8, Buffer.from("synthetic firmware"));
  ev(7, EV_VAR, Buffer.concat([EFI_GLOBAL, u64le(10), u64le(1), Buffer.from("SecureBoot", "utf16le"), Buffer.from([secureBoot])]));
  ev(4, EV_ACTION, Buffer.from("Calling EFI Application from Boot Option"));
  for (const p of [0, 4, 7]) ev(p, EV_SEP, Buffer.alloc(4, 0));
  for (const a of apps) ev(4, EV_APP, Buffer.from("device path"), a);
  // the kernel's own EFI stub: the initrd and the command line it was handed (digests are of the measured bytes, not of this record)
  if (kernelRecords) { ev(9, EV_TAG, Buffer.from("Linux initrd"), sha("initrd bytes")); ev(9, EV_TAG, Buffer.from("LOADED_IMAGE::LoadOptions"), sha("command line")); }
  for (const x of extra) ev(x.pcr, x.type, x.data || Buffer.from("x"), x.digest || sha(x.data || Buffer.from("x")));
  const hdr = Buffer.concat([Buffer.from("Spec ID Event03\0", "latin1"), u32le(0), Buffer.from([0, 2, 0, 2]), u32le(1), Buffer.from([0x0b, 0, 32, 0]), Buffer.from([0])]);
  const parts = [Buffer.concat([u32le(0), u32le(3), Buffer.alloc(20, 0), u32le(hdr.length), hdr])];
  const pcrs = new Map();
  for (const x of events) {
    parts.push(Buffer.concat([u32le(x.pcr), u32le(x.type), u32le(1), Buffer.from([0x0b, 0]), x.digest, u32le(x.data.length)]), x.data);
    pcrs.set(x.pcr, sha(pcrs.get(x.pcr) || Buffer.alloc(32, 0), x.digest));
  }
  return { log: Buffer.concat(parts), pcrs };
}

const world = haveOpenssl ? makeVbsWorld(tmpdir("linuxhost-")) : null;
// One attach as an honest host would send it; hooks bend one input each.
const HOSTKEY = randomBytes(32);   // stands for the image's Ed25519 public key of one boot
function attach(w, { log = {}, quote = {}, statement = Buffer.from(JSON.stringify({ stated: true })), policy = {}, mutate = null, romsPcr2 = null, quotePcrs = null, session = false, hostKey = HOSTKEY, pcr15 = hostKey ? linuxHostKeyPcr(hostKey) : null } = {}) {
  const nonce = randomBytes(32), credential = randomBytes(32);
  const bound = linuxHostBinding(w.transport.spki, nonce, statement);
  const L = linuxLog(log);
  if (pcr15 && !L.pcrs.has(15)) L.pcrs.set(15, pcr15);   // extended by the running image, so in the TPM and not in the firmware log
  if (romsPcr2) L.pcrs.set(2, romsPcr2);   // the option ROMs' value in the TPM (not replayed from the log)
  const Q = buildQuote({ aikPriv: w.aik.privateKey, aikName: w.aik.name, pcrs: quotePcrs || L.pcrs, pcr0: w.pcr0, extraData: sha(bound), select: [...LINUXHOST_QUOTE_PCRS], ...quote });
  const evidence = { statement: b64(statement), signature: b64(cryptoSign(null, bound, w.transport.privateKey)), log: b64(L.log),
                     quote: { attest: b64(Q.attest), sig: b64(Q.sig), aikPub: b64(w.aik.tpmtPublic) }, credential: b64(credential),
                     ek: { cert: b64(w.ek.cert), chain: [b64(w.ca.inter)] }, pcr0: w.pcr0.toString("hex"), ...(hostKey ? { hostKey: b64(hostKey) } : {}) };
  const input = { evidence, nonce, transportKeySpki: w.transport.spki, expectedCredential: credential, mintedFor: { ekCert: w.ek.cert, aikName: w.aik.name } };
  if (mutate) mutate(input, { bound, L });
  if (session) return input;
  return verifyLinuxHostEvidence(input, { ekRoots: w.ca.bundlePem, images: [IMAGE.toString("hex")], ...policy });
}

test("the node and the relay build the same transcript, under a domain of their own", () => {
  assert.equal(LINUX_HOST_FORMAT, LINUXHOST_FORMAT); assert.equal(LINUX_HOST_BIND_DOMAIN, LINUXHOST_BIND_DOMAIN);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), randomBytes(32)]), nonce = randomBytes(32), st = Buffer.from("{}");
  assert.deepEqual(nodeBinding(spki, nonce, st), linuxHostBinding(spki, nonce, st));
  assert.notDeepEqual(linuxHostBinding(spki, nonce, st), hvNodeBinding(spki, nonce, st), "a Linux host's quote never verifies as a Windows node's");
  assert.deepEqual(parseToolOutput("ek-cert 00ff\naik-name 000b\nnoise\n"), { "ek-cert": "00ff", "aik-name": "000b" });
});

test("a direct boot of a listed image, Secure Boot on: admissible, and says what it is not", { skip: !haveOpenssl }, () => {
  const r = attach(world);
  assert.equal(r.ok, true, r.reasons.join("; ")); assert.equal(r.admissible, true);
  assert.equal(r.format, LINUXHOST_FORMAT); assert.equal(r.tier, "linux-host"); assert.equal(r.hostExcluded, false); assert.equal(r.teeCpu, null); assert.equal(r.measurement, null);
  assert.deepEqual(r.omissions, [...LINUXHOST_OMISSIONS]); assert.match(r.scope, /host attach only/);
  assert.equal(r.boot.image, IMAGE.toString("hex")); assert.equal(r.boot.secureBoot, 1);
  assert.equal(r.boot.pcrs[8], "0".repeat(64)); assert.equal(r.hostStatement.json.stated, true);
});

test("the image list is the whole policy: empty refuses, an unlisted image refuses", { skip: !haveOpenssl }, () => {
  for (const images of [[], undefined, ["not hex"], [sha("another image").toString("hex")]]) {
    const r = attach(world, { policy: { images } });
    assert.equal(r.admissible, false); assert.ok(fails(r, /listed image/)); assert.equal(r.tier, null); assert.equal(r.boot, null);
  }
});

test("Secure Boot off refuses", { skip: !haveOpenssl }, () => {
  const r = attach(world, { log: { secureBoot: 0 } });
  assert.equal(r.admissible, false); assert.ok(fails(r, /Secure Boot on/));
});

test("anything between firmware and the image refuses: a shim, a boot loader, command line or initrd additions", { skip: !haveOpenssl }, () => {
  const shim = attach(world, { log: { apps: [sha("shim"), IMAGE] } });
  assert.ok(fails(shim, /one listed image and nothing else/), "a listed image started by a shim is still refused");
  const KERNEL = sha("the kernel inside the image"), both = `${IMAGE.toString("hex")}:${KERNEL.toString("hex")}`;
  assert.equal(attach(world, { log: { apps: [IMAGE, KERNEL] }, policy: { images: [both] } }).admissible, true, "firmware that also records the image's own kernel");
  assert.equal(attach(world, { policy: { images: [both] } }).admissible, true, "firmware that records the image alone, with the kernel listed");
  assert.ok(fails(attach(world, { log: { apps: [IMAGE, KERNEL] } }), /one listed image and nothing else/), "a second application with no kernel listed");
  assert.ok(fails(attach(world, { log: { apps: [IMAGE, sha("something else")] }, policy: { images: [both] } }), /one listed image and nothing else/), "a second application that is not the listed kernel");
  assert.ok(fails(attach(world, { log: { apps: [IMAGE, KERNEL, KERNEL] }, policy: { images: [both] } }), /one listed image and nothing else/), "a third application");
  assert.ok(fails(attach(world, { log: { apps: [KERNEL, IMAGE] }, policy: { images: [both] } }), /one listed image and nothing else/), "the kernel started first");
  assert.ok(fails(attach(world, { log: { apps: [] } }), /one listed image and nothing else/));
  assert.ok(fails(attach(world, { log: { extra: [{ pcr: 4, type: EV_IPL }] } }), /one listed image and nothing else/), "an unexpected kind of PCR 4 event");
  assert.ok(fails(attach(world, { log: { extra: [{ pcr: 8, type: EV_IPL, data: Buffer.from("grub_cmd: linux /vmlinuz") }] } }), /PCR 8/));
  assert.ok(fails(attach(world, { log: { extra: [{ pcr: 9, type: EV_IPL, data: Buffer.from("(hd0,gpt2)/boot/grub/grub.cfg") }] } }), /PCR 9/));
  assert.ok(fails(attach(world, { log: { extra: [{ pcr: 14, type: EV_IPL, data: Buffer.from("MokList") }] } }), /PCR 14/));
  for (const pcr of [12, 13]) assert.ok(fails(attach(world, { log: { extra: [{ pcr, type: EV_IPL }] } }), new RegExp(`PCR ${pcr}`)));
  assert.equal(attach(world, { log: { kernelRecords: false } }).admissible, true, "the kernel's own PCR 9 records are tolerated, not required");
});

test("a log that is not what the TPM measured refuses: an event left out, a PCR extended behind the log", { skip: !haveOpenssl }, () => {
  // the TPM saw a boot loader on PCR 8; the host sends a log without it
  const dirty = linuxLog({ extra: [{ pcr: 8, type: EV_IPL }] });
  const r = attach(world, { quotePcrs: dirty.pcrs });
  assert.equal(r.admissible, false); assert.ok(fails(r, /PCR digest/));
  // a PCR 7 variable event whose data was edited after measurement
  const edited = attach(world, { mutate: (i) => { const log = Buffer.from(i.evidence.log, "base64"); const at = log.indexOf(Buffer.from("SecureBoot", "utf16le")); log[at + 20] ^= 1; i.evidence.log = b64(log); } });
  assert.equal(edited.admissible, false);
  // a quote over another PCR selection (the Windows node's)
  assert.ok(fails(attach(world, { quote: { select: [0, 7, 12, 13, 14] } }), /PCR selection/));
});

test("the TPM, the credential and possession: each refuses alone", { skip: !haveOpenssl }, () => {
  assert.ok(fails(attach(world, { policy: { ekRoots: "" } }), /pinned TPM root/), "no roots: fail closed");
  assert.ok(fails(attach(world, { mutate: (i) => { i.expectedCredential = randomBytes(32); } }), /credential/));
  assert.ok(fails(attach(world, { mutate: (i) => { i.mintedFor = null; } }), /minted for/));
  assert.ok(fails(attach(world, { mutate: (i) => { i.nonce = randomBytes(32); } }), /extraData == challenge/), "a replayed frame");
  assert.ok(fails(attach(world, { mutate: (i) => { i.evidence.signature = b64(randomBytes(64)); } }), /possession/));
  assert.ok(fails(attach(world, { mutate: (i) => { i.evidence.statement = b64(Buffer.from("{\"stated\":false}")); } }), /extraData == challenge/), "the statement is bound");
  const other = makeVbsWorld(tmpdir("linuxhost-b-"));
  assert.ok(fails(attach(world, { mutate: (i) => { i.transportKeySpki = other.transport.spki; } }), /extraData == challenge|possession/), "another key cannot ride this quote");
  for (const junk of [null, {}, { evidence: "x" }]) assert.equal(verifyLinuxHostEvidence(junk || undefined, { images: [IMAGE.toString("hex")] }).admissible, false);
});

test("the host key: the quote must show PCR 15 as the one extension of the key the evidence names", { skip: !haveOpenssl }, () => {
  const ok = attach(world);
  assert.equal(ok.admissible, true); assert.equal(ok.boot.hostKey, HOSTKEY.toString("hex"));
  assert.ok(fails(attach(world, { hostKey: null }), /host key/), "no host key named");
  assert.equal(attach(world, { hostKey: null, pcr15: null }).admissible, false, "an image that made no key (PCR 15 untouched) is not admissible");
  const other = randomBytes(32);
  assert.ok(fails(attach(world, { hostKey: other, pcr15: linuxHostKeyPcr(HOSTKEY) }), /PCR digest/), "the evidence names a key the TPM did not record");
  const twice = createHash("sha256").update(linuxHostKeyPcr(HOSTKEY)).update(createHash("sha256").update("enclave-linux-host-key-v1\n").update(other).digest()).digest();
  assert.ok(fails(attach(world, { pcr15: twice }), /PCR digest/), "a second key extended after the first");
  assert.ok(fails(attach(world, { log: { extra: [{ pcr: 15, type: EV_IPL }] } }), /host key/), "the firmware log itself extends PCR 15");
  assert.ok(fails(attach(world, { mutate: (i) => { i.evidence.hostKey = b64(Buffer.alloc(31, 1)); } }), /host key/), "a key of the wrong length");
});

test("stage 3 gate: a guest's report verifies under the attached host's key and under no other boot's", { skip: !haveOpenssl }, () => {
  const bootKey = () => { const k = generateKeyPairSync("ed25519"); return { privateKey: k.privateKey, publicKey: k.publicKey.export({ type: "spki", format: "der" }).subarray(-32) }; };
  const thisBoot = bootKey(), otherBoot = bootKey();
  const launchDigest = linuxHostLaunchDigest({ kernelSha256: sha("k"), initrdSha256: sha("i"), cmdlineSha256: sha("c") });
  const deploymentId = "0x" + sha("a deployment").toString("hex"), spki = randomBytes(44), nonce = randomBytes(32);
  const doc = (k) => ({ format: LINUXHOST_VM_FORMAT, report: signLinuxHostReport({ launch: launchDigest, deployment: Buffer.from(deploymentId.slice(2), "hex"), data: linuxHostVmUserData(spki, nonce) }, k.privateKey, k.publicKey).toString("base64") });
  const policy = { ekRoots: world.ca.bundlePem, images: [IMAGE.toString("hex")] }, launch = [{ launchDigest: launchDigest.toString("hex"), guestSvn: 0 }];
  const prove = (d, hostSession, p = policy) => verifyLinuxHostVmProof(d, spki, nonce, { deploymentId, launch, hostSession, policy: p });
  const attached = attach(world, { session: true, hostKey: thisBoot.publicKey });
  assert.deepEqual(prove(doc(thisBoot), attached), { ok: true, measurement: launchDigest.toString("hex"), guestSvn: 0 });
  assert.match(prove(doc(otherBoot), attached).reason, /another boot/, "a report from another boot of any host");
  assert.match(prove(doc(thisBoot), attach(world, { session: true, hostKey: otherBoot.publicKey })).reason, /another boot/, "this report against another boot's attach");
  assert.match(prove(doc(thisBoot), attach(world, { session: true, hostKey: thisBoot.publicKey, log: { secureBoot: 0 } })).reason, /host boot verification failed/, "a host whose own boot is refused vouches for nothing");
  assert.match(prove(doc(thisBoot), attached, { ekRoots: world.ca.bundlePem, images: [] }).reason, /admitted host images/);
  assert.match(prove(doc(thisBoot), null).reason, /host session/);
});

test("the host's agent admits a whole-VM app on a Linux host on that host's report and no other", { skip: !haveOpenssl, timeout: 60000 }, async () => {
  const bootKey = () => { const k = generateKeyPairSync("ed25519"); return { privateKey: k.privateKey, publicKey: k.publicKey.export({ type: "spki", format: "der" }).subarray(-32) }; };
  const thisBoot = bootKey(), otherBoot = bootKey();
  const launchDigest = linuxHostLaunchDigest({ kernelSha256: sha("k"), initrdSha256: sha("i"), cmdlineSha256: sha("c") }), ROOT = "5a".repeat(32);
  const expected = snpVmExpectation(JSON.stringify({ runtime: "sev-snp-vm", image: { rootHash: ROOT }, linuxHost: { launch: [{ launchDigest: launchDigest.toString("hex"), guestSvn: 0 }] } }));
  const id = "0x" + sha("a deployment").toString("hex"), dir = tmpdir("lh-front-");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", "/CN=guest.test", "-addext", "subjectAltName=DNS:guest.test", "-days", "1",
    "-keyout", path.join(dir, "g.key"), "-out", path.join(dir, "g.pem")], { stdio: "ignore" });
  const cert = fs.readFileSync(path.join(dir, "g.pem")), key = fs.readFileSync(path.join(dir, "g.key"));
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), cert.toString()]);
  const spki = new X509Certificate(cert).publicKey.export({ format: "der", type: "spki" });
  // the guest's front: the document it would serve, its report signed by `signer` for `deployment`
  const front = async ({ signer = thisBoot, deployment = id, format = LINUXHOST_VM_FORMAT } = {}) => {
    const server = https.createServer({ key, cert }, (req, res) => {
      const u = new URL(req.url, "https://guest.test");
      if (u.pathname === "/.well-known/enclave-ready") { res.writeHead(200); res.end("ok"); return; }
      const nonce = Buffer.from(u.searchParams.get("nonce"), "hex");
      const report = signLinuxHostReport({ launch: launchDigest, deployment: Buffer.from(deployment.slice(2), "hex"), data: linuxHostVmUserData(spki, nonce) }, signer.privateKey, signer.publicKey);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ format, platform: "linux-host", nonce: nonce.toString("hex"), transportKey: spki.toString("base64"), appSha256: ROOT, report: report.toString("base64"), hostData: deployment.slice(2) }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const exp = { ...expected, snpVm: { port: server.address().port } }, ingress = new SnpVmIngress({ expected: () => exp });
    const hostSession = attach(world, { session: true, hostKey: thisBoot.publicKey });
    return { close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
      probe: (extra = {}) => probeGuest({ deploymentId: id, hostname: "guest.test", expected: exp, openApp: (d) => ingress.open(d),
        linuxHostVm: { policy: { ekRoots: world.ca.bundlePem, images: [IMAGE.toString("hex")] }, hostSession }, ...extra }) };
  };
  let g = await front();
  try {
    const r = await g.probe();
    assert.equal(r.verified, true); assert.equal(r.ready, true); assert.equal(r.appSha256, ROOT); assert.equal(r.runtimeId, expected.runtimeId);
    await assert.rejects(g.probe({ linuxHostVm: { policy: { ekRoots: world.ca.bundlePem, images: [] } } }), /whole-VM guest proof refused: explicit TPM roots and admitted host images/);
    await assert.rejects(g.probe({ linuxHostVm: { policy: { ekRoots: world.ca.bundlePem, images: [IMAGE.toString("hex")] } } }), /whole-VM guest proof refused: a complete authenticated host session/);
    await assert.rejects(g.probe({ linuxHostVm: { policy: { ekRoots: world.ca.bundlePem, images: [sha("another host image").toString("hex")] }, hostSession: attach(world, { session: true, hostKey: thisBoot.publicKey }) } }), /host boot verification failed/);
  } finally { await g.close(); }
  for (const [bend, why] of [[{ signer: otherBoot }, /another boot/], [{ deployment: "0x" + sha("another").toString("hex") }, /another deployment/], [{ format: "shield-vm-v1" }, /not a Linux host whole-VM document/]]) {
    g = await front(bend);
    try { await assert.rejects(g.probe(), why); } finally { await g.close(); }
  }
});

test("a host proves its own boot to its own agent, and only an admissible one", { skip: !haveOpenssl }, async () => {
  const hex = (b) => Buffer.from(b).toString("hex");
  const pem = (der) => `-----BEGIN CERTIFICATE-----\n${Buffer.from(der).toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
  // the TPM tool as tpm-evidence.sh answers it, over the synthetic world; `log` bends the firmware log
  const machine = (log = {}, hostKey = HOSTKEY) => {
    const L = linuxLog(log); L.pcrs.set(15, linuxHostKeyPcr(hostKey));
    const tpm = async (cmd) => {
      const [c, a, b] = cmd.split(" ");
      if (c === "keys") return { "ek-cert": hex(world.ek.cert), "aik-pub": hex(world.aik.tpmtPublic), "aik-name": hex(world.aik.name) };
      if (c === "log") return { log: "/sys/kernel/security/tpm0/binary_bios_measurements" };
      if (c === "activate") return { credential: hex(activateCredential(world.ek.privateKey, world.aik.name, Buffer.from(a, "hex"), Buffer.from(b, "hex"))) };
      if (c === "quote") { const Q = buildQuote({ aikPriv: world.aik.privateKey, aikName: world.aik.name, pcrs: L.pcrs, pcr0: world.pcr0, extraData: Buffer.from(a, "hex"), select: [...LINUXHOST_QUOTE_PCRS] });
        return { attest: hex(Q.attest), sig: hex(Q.sig), "aik-pub": hex(world.aik.tpmtPublic), pcr0: world.pcr0.toString("hex") }; }
      if (c === "hostkey") return { "host-key": hex(hostKey) };
      throw new Error("unknown TPM command");
    };
    return { tpm, readLog: () => L.log };
  };
  const policy = { ekRoots: world.ca.bundlePem + pem(world.ca.inter), images: [IMAGE.toString("hex")] };
  let clock = 1_800_000_000_000;
  const proof = new LinuxHostProof({ ...machine(), policy, now: () => clock });
  const session = await proof.get();
  assert.equal(verifyLinuxHostEvidence(session, policy).boot.hostKey, HOSTKEY.toString("hex"));
  assert.equal(proof.current.image, IMAGE.toString("hex"));
  assert.equal(await proof.get(), session, "kept while fresh");
  clock += 31000;
  assert.notEqual(await proof.get(), session, "collected again when stale");
  await assert.rejects(new LinuxHostProof({ ...machine({ secureBoot: 0 }), policy }).get(), /own boot is not admissible: .*Secure Boot on/);
  await assert.rejects(new LinuxHostProof({ ...machine(), policy: { ...policy, images: [sha("another image").toString("hex")] } }).get(), /own boot is not admissible/);
  assert.throws(() => new LinuxHostProof({ ...machine(), policy: { ekRoots: policy.ekRoots, images: [] } }), /explicit policy/);
});


test("a TPM maker that is not on-die is refused, and admitted only by an explicit lab policy naming it", { skip: !haveOpenssl }, async () => {
  const { issueEk } = await import("./fixtures/vbs-synthetic.mjs");
  const other = issueEk(world.dir, { manufacturer: "4E544300" }).cert;   // a discrete TPM vendor id, under the same pinned CA
  const swap = (input) => { input.evidence.ek.cert = Buffer.from(other).toString("base64"); input.mintedFor.ekCert = other; };
  const refused = attach(world, { mutate: swap });
  assert.equal(refused.admissible, false);
  assert.ok(refused.reasons.some((r) => /on-die firmware TPM/.test(r)), refused.reasons.join("; "));
  const id = /id:([0-9a-fA-F]{8})/.exec(refused.reasons.join(" "))[1];
  // another maker's name in the lab list changes nothing
  assert.equal(attach(world, { mutate: swap, policy: { labTpmMakers: ["00000000"] } }).admissible, false);
  const lab = attach(world, { mutate: swap, policy: { labTpmMakers: [id] } });
  assert.ok(!lab.reasons.some((r) => /on-die firmware TPM/.test(r)), lab.reasons.join("; "));
  assert.ok(lab.warnings.some((w) => /^LAB: /.test(w)), "a lab admission says so");
});

test("an image that quotes the option ROMs too (PCR 2): admitted, and PCR 2 recorded beside PCR 0", { skip: !haveOpenssl }, () => {
  const world2 = world, pcr2 = randomBytes(32);
  const v = attachWithRoms(world2, pcr2, pcr2);
  assert.equal(v.admissible, true, v.reasons.join("; "));
  assert.equal(v.boot.pcr2, pcr2.toString("hex"));
  assert.equal(v.boot.pcr0, world2.pcr0.toString("hex"));
  // the value the evidence states must be what the TPM quoted
  const wrong = attachWithRoms(world2, pcr2, randomBytes(32));
  assert.equal(wrong.admissible, false);
  assert.ok(wrong.reasons.some((r) => /PCR digest/.test(r)), wrong.reasons.join("; "));
  const missing = attachWithRoms(world2, pcr2, null);
  assert.equal(missing.admissible, false);
  assert.ok(missing.reasons.some((r) => /pcr2 missing/.test(r)), missing.reasons.join("; "));
  // an image that does not quote PCR 2 still attaches, with no PCR 2 recorded
  const old = attach(world2);
  assert.equal(old.admissible, true, old.reasons.join("; "));
  assert.equal(old.boot.pcr2, null);
});

// one attach over the selection with PCR 2: tpmPcr2 is what the TPM holds and quotes, stated what the evidence says
function attachWithRoms(w, tpmPcr2, stated) {
  return attach(w, { quote: { select: [...LINUXHOST_QUOTE_PCRS_WITH_ROMS] }, romsPcr2: tpmPcr2,
    mutate: (input) => { if (stated) input.evidence.pcr2 = stated.toString("hex"); else delete input.evidence.pcr2; } });
}
