// /usr/lib/enclave/hostd.mjs - the host's own service (stage 3, LAB). At boot it makes the host key, records it in
// the TPM, and from then on is the only thing that starts tenant guests and the only thing that signs reports for
// them. So a report says what THIS process started, under a key the attach ties to this boot of this image.
//
//   the key      Ed25519, made in memory, never written anywhere. PCR 15 is extended once with
//                sha256("enclave-linux-host-key-v1\n" || public key); the public half goes to /run/enclave/host-key.pub
//                for the attach. If PCR 15 is not all zeros first, or the extension fails, no key is offered at all: a
//                host that cannot bind its key signs nothing. The service is never restarted (a second key could not
//                be recorded), so a crash means no more reports until the machine restarts.
//                Optional beside them: root.img and root.verity (the app image's disks, given to the guest read-only
//                as virtio disks with the serials its init looks for, ROOT-DATA and ROOT-HASH), front-port (a
//                loopback port of the HOST forwarded to the guest's front on 8443, with a network for the guest
//                through QEMU's address translation), memory-mib and cpus, and gpu-share ("CARD MILLI VRAM_MIB": the
//                share of a card the lease bought; the guest gets a vsock device and the share switch sends its
//                connections on port 9720 to that card's Shield worker in the owner's system, and nowhere else).
//   a guest      /run/enclave/guests/NAME/{kernel,initrd,cmdline,deployment[,svn]} put there by whoever asks for the
//                launch. hostd hashes the three files itself, starts QEMU with exactly those files, and remembers the
//                launch digest and deployment for that process. The guest reaches hostd through a virtio serial port
//                ("enclave.report"): it writes 64 bytes, it gets a 240-byte report back. Which guest is asking is
//                which socket, never anything the guest says.
//   control      /run/enclave/hostd.sock, root only, one JSON line: {"op":"launch"|"stop"|"list","name":...}
//   owner        /run/enclave/owner.sock, the far end of the owner's system's virtio serial port "enclave.owner"
//                (owner-guest.sh; framing and rules in owner-port.mjs; docs/design/linux-shield-local-run.md). The
//                owner uploads an app guest of their own (kernel, initrd, command line, spec), launches, stops and
//                watches it, and reads this host's attach evidence for a nonce of their own. An owner guest is no
//                lease: its report names a zero deployment, it has no network, and it is reached over vsock
//                through vsockrelay, which checks the peer of every connection.
//   confinement  each guest's QEMU runs as a user id of its own (no account, no home, nothing else owned by it), in the
//                group that may open /dev/kvm, under QEMU's seccomp sandbox (no new privileges, no child processes,
//                no obsolete or resource-control calls). Its files are that user's alone. A guest is refused when the
//                host would be left with less than a gigabyte of free memory.
// Not yet: tenant images from the network, a tenant's own network policy, CPU limits.
import { generateKeyPairSync, createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { signLinuxHostReport, linuxHostLaunchDigest } from "./linuxhost-report.mjs";
import { FrameReader, encodeFrame, IDLE_MS, MAX_PAYLOAD, FILES, MAX_FILE, OWNER_CID, validateSpec, checkName, relayArgs, ownerQemuArgs, GPU_SHARE_PORT, parseGpuShare, gpuShareTable } from "./owner-port.mjs";

// REHEARSAL: started by a user other than root, this is a test of the owner path on a workstation (test/
// linuxhost-owner-rehearsal.mjs), never a host: its state is under ENCLAVE_HOSTD_RUN, guests are not confined under
// users of their own (only root can do that), the TPM is whatever tpm2 tools are on PATH, and the owner is this machine
// itself over vsock loopback (CID 1). The image runs hostd as root, where none of this applies.
const REHEARSAL = process.getuid() !== 0;
if (REHEARSAL && !process.env.ENCLAVE_HOSTD_RUN) { console.error("[enclave hostd] not root: a rehearsal needs ENCLAVE_HOSTD_RUN"); process.exit(2); }
const RUN = REHEARSAL ? process.env.ENCLAVE_HOSTD_RUN : "/run/enclave", GUESTS = `${RUN}/guests`, KEY_PCR = 15, KEY_DOMAIN = "enclave-linux-host-key-v1\n";
const asUser = (uid) => (REHEARSAL ? {} : { uid, gid: KVM_GID });
const own = (p, uid, gid) => { if (!REHEARSAL) fs.chownSync(p, uid, gid); };
const log = (m) => console.log(`[enclave hostd] ${m}`);
const sha256 = (...p) => { const h = createHash("sha256"); for (const x of p) h.update(x); return h.digest(); };
const fileSha256 = (p) => sha256(fs.readFileSync(p));
fs.mkdirSync(GUESTS, { recursive: true, mode: 0o711 });
// a guest's QEMU, as its own user, must be able to walk to its own directory and nowhere else: these two can be
// passed through and not listed, and everything private beneath them has its own mode
for (const d of [RUN, GUESTS]) fs.chmodSync(d, 0o711);

// ---- the host key, bound to this boot or not offered
let key = null;
try {
  if (fs.existsSync(`${RUN}/host-key.pub`)) throw new Error("a host key was already made in this boot");
  const before = execFileSync("tpm2_pcrread", [`sha256:${KEY_PCR}`]).toString();
  if (!/0x0{64}\s*$/.test(before.trim())) throw new Error(`PCR ${KEY_PCR} is not empty`);
  const k = generateKeyPairSync("ed25519"), pub = k.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  execFileSync("tpm2_pcrextend", [`${KEY_PCR}:sha256=${sha256(KEY_DOMAIN, pub).toString("hex")}`]);
  const want = sha256(Buffer.alloc(32), sha256(KEY_DOMAIN, pub)).toString("hex");
  if (!execFileSync("tpm2_pcrread", [`sha256:${KEY_PCR}`]).toString().toLowerCase().includes(want)) throw new Error(`PCR ${KEY_PCR} does not hold the key after the extension`);
  fs.writeFileSync(`${RUN}/host-key.pub`, pub, { mode: 0o444 });
  key = { privateKey: k.privateKey, publicKey: pub };
  log(`host key ${sha256(pub).toString("hex").slice(0, 16)}... recorded in PCR ${KEY_PCR}`);
} catch (e) { log(`NO HOST KEY: ${e.message}. This boot signs no reports.`); }

// ---- guests
const guests = new Map();   // name -> { launch, deployment, svn, child, server }
const KVM_GID = (() => { try { return fs.statSync("/dev/kvm").gid; } catch { return null; } })();
let nextUid = 61000;         // one user id per guest launch, never reused in a boot
const SANDBOX = "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny";
const freeMiB = () => { const m = /^MemAvailable:\s+(\d+) kB/m.exec(fs.readFileSync("/proc/meminfo", "utf8")); return m ? Math.floor(Number(m[1]) / 1024) : 0; };
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
function launch(name) {
  if (!key) throw new Error("this boot has no host key");
  if (!NAME.test(name || "")) throw new Error("bad guest name");
  if (guests.has(name)) throw new Error("that guest is running");
  if (KVM_GID === null) throw new Error("this machine has no KVM");
  const d = `${GUESTS}/${name}`, f = (n) => `${d}/${n}`;
  const cmdline = fs.readFileSync(f("cmdline"), "utf8").replace(/\n+$/, "");
  if (!cmdline || cmdline.length > 4096 || /[^\x20-\x7e]/.test(cmdline)) throw new Error("the command line is 1 to 4096 printable characters");
  const dep = fs.readFileSync(f("deployment"), "utf8").trim();
  if (!/^0x[0-9a-f]{64}$/.test(dep) || /^0x0{64}$/.test(dep)) throw new Error("deployment is 0x and 64 hex digits, not zero");
  const svn = fs.existsSync(f("svn")) ? Number(fs.readFileSync(f("svn"), "utf8").trim()) : 0;
  if (!Number.isInteger(svn) || svn < 0 || svn > 0xffffffff) throw new Error("bad guest SVN");
  // the files are copied before they are hashed, so what is hashed is what boots whatever the caller does next
  for (const n of ["kernel", "initrd"]) fs.copyFileSync(f(n), f(`${n}.boot`));
  const g = { launch: linuxHostLaunchDigest({ kernelSha256: fileSha256(f("kernel.boot")), initrdSha256: fileSha256(f("initrd.boot")), cmdlineSha256: sha256(Buffer.from(cmdline, "utf8")) }),
              deployment: Buffer.from(dep.slice(2), "hex"), svn, reports: 0 };
  try { fs.unlinkSync(f("report.sock")); } catch {}
  g.server = net.createServer((c) => {   // the guest's report port: 64 bytes in, one report out, as often as it asks
    let buf = Buffer.alloc(0);
    c.on("data", (x) => { buf = Buffer.concat([buf, x]); while (buf.length >= 64) { const data = buf.subarray(0, 64); buf = buf.subarray(64);
      c.write(signLinuxHostReport({ launch: g.launch, deployment: g.deployment, data: Buffer.from(data), guestSvn: g.svn }, key.privateKey, key.publicKey)); g.reports++; } });
    c.on("error", () => {});
  });
  g.server.listen(f("report.sock"));
  const uid = nextUid++;
  const num = (n, lo, hi, dflt) => fs.existsSync(f(n)) ? Math.min(Math.max(Number(fs.readFileSync(f(n), "utf8")) | 0, lo), hi) : dflt;
  const mem = num("memory-mib", 256, 65536, 1024), cpus = num("cpus", 1, 64, 2);
  if (freeMiB() < mem + 1024) { g.server.close(); throw new Error(`not enough free memory for a ${mem} MiB guest`); }
  const extra = [];
  // the app image's disks: read-only, and what is on them is the guest's to verify (dm-verity under a root hash that
  // is part of the measured command line), not the host's word
  if (fs.existsSync(f("root.img")) && fs.existsSync(f("root.verity")))
    extra.push("-drive", `file=${f("root.img")},if=none,id=rootd,format=raw,readonly=on`, "-device", "virtio-blk-pci,drive=rootd,serial=ROOT-DATA",
               "-drive", `file=${f("root.verity")},if=none,id=rooth,format=raw,readonly=on`, "-device", "virtio-blk-pci,drive=rooth,serial=ROOT-HASH");
  // a share of a card: a vsock device of its own, and a line in the share switch's table while it runs
  let share = null;
  if (fs.existsSync(f("gpu-share"))) {
    share = parseGpuShare(fs.readFileSync(f("gpu-share"), "utf8"));
    if (!share) { g.server.close(); throw new Error("the gpu-share file is not CARD MILLI VRAM_MIB"); }
    if (!shareSwitch()) { g.server.close(); throw new Error("this host's GPU share switch is not running"); }
    g.cid = nextCid++; g.share = share;
    extra.push("-device", `vhost-vsock-pci,guest-cid=${g.cid}`);
  }
  const frontPort = num("front-port", 1024, 65535, 0);
  if (frontPort) extra.push("-netdev", `user,id=n0,hostfwd=tcp:127.0.0.1:${frontPort}-:8443`, "-device", "virtio-net-pci,netdev=n0");
  // everything the guest's QEMU may touch becomes that user's, and nothing else is
  fs.writeFileSync(f("console.log"), "");
  for (const n of ["kernel.boot", "initrd.boot", "root.img", "root.verity", "console.log", "report.sock"]) if (fs.existsSync(f(n))) { fs.chownSync(f(n), uid, KVM_GID); if (n !== "report.sock") fs.chmodSync(f(n), n === "console.log" ? 0o600 : 0o400); }
  fs.chownSync(d, uid, 0); fs.chmodSync(d, 0o710);
  g.child = spawn("qemu-system-x86_64", ["-name", `enclave-tenant-${name}`, "-sandbox", SANDBOX, "-machine", "q35,accel=kvm", "-cpu", "host", "-smp", String(cpus), "-m", `${mem}M`, "-nodefaults", "-display", "none", "-no-reboot",
    "-kernel", f("kernel.boot"), "-initrd", f("initrd.boot"), "-append", cmdline, "-serial", `file:${f("console.log")}`,
    "-device", "virtio-serial-pci", "-chardev", `socket,id=rep,path=${f("report.sock")}`, "-device", "virtserialport,chardev=rep,name=enclave.report", "-device", "virtio-rng-pci", ...extra],
    { stdio: ["ignore", "inherit", "inherit"], uid, gid: KVM_GID, cwd: "/", env: { PATH: "/usr/bin:/bin" } });
  g.child.on("exit", (code) => { log(`guest ${name} ended (${code}) after ${g.reports} report(s)`); g.server.close(); guests.delete(name); if (g.share) writeShareTable(); });
  guests.set(name, g);
  if (g.share) { writeShareTable(); log(`guest ${name}: ${g.share.milli / 10}% of card ${g.share.card} (${g.share.vramMiB} MiB), vsock CID ${g.cid}`); }
  g.uid = uid;
  log(`guest ${name} started as user ${uid}, sandboxed: launch ${g.launch.toString("hex")}, deployment ${dep}`);
  return { launch: g.launch.toString("hex"), deployment: dep };
}

// ---- owner launches (docs/design/linux-shield-local-run.md): the machine owner's own app guests, asked for through
// the owner port. Never a lease: the report names a zero deployment, and the guest is reached only over vsock through
// relays that check the peer. Its files are kept apart from the tenant guests', under OWNER.
// ---- the GPU share switch: one vsockrelay -share for the host, started at the first share, as a user of its own. It
// reads SHARES for every connection, so a guest's line goes the moment the guest does.
const SHARES = `${RUN}/gpu-shares`;
let switchProc = null;
function writeShareTable() {
  const rows = [...guests.values()].filter((x) => x.share && !x.owner).map((x) => ({ cid: x.cid, card: x.share.card }));
  fs.writeFileSync(`${SHARES}.new`, gpuShareTable(rows), { mode: 0o644 }); fs.renameSync(`${SHARES}.new`, SHARES);
}
function shareSwitch() {
  if (switchProc && switchProc.exitCode === null) return true;
  if (!fs.existsSync(SHARES)) fs.writeFileSync(SHARES, "", { mode: 0o644 });
  const uid = nextUid++;
  switchProc = spawn(REHEARSAL ? process.env.ENCLAVE_VSOCKRELAY : "/usr/lib/enclave/vsockrelay", ["-share", `vsock:${GPU_SHARE_PORT}=${SHARES}`],
    { stdio: ["ignore", "inherit", "inherit"], ...(REHEARSAL ? {} : { uid, gid: uid }), cwd: "/", env: { PATH: "/usr/bin:/bin" } });
  switchProc.on("exit", (code) => log(`the GPU share switch ended (${code})`));
  log(`the GPU share switch listens on vsock ${GPU_SHARE_PORT} as user ${uid}`);
  return true;
}
const OWNER = `${RUN}/owner`, ZERO_DEPLOYMENT = Buffer.alloc(32);
fs.mkdirSync(OWNER, { recursive: true, mode: 0o700 }); fs.chmodSync(OWNER, 0o711);
let nextCid = 100;           // owner guests' vsock CIDs, never reused in a boot (the owner's system is CID 3)
// the guests' QEMU, as their own users, open the vsock device through the kvm group
if (!REHEARSAL) try { execFileSync("modprobe", ["vhost_vsock"]); if (KVM_GID !== null) { fs.chownSync("/dev/vhost-vsock", 0, KVM_GID); fs.chmodSync("/dev/vhost-vsock", 0o660); } }
catch (e) { log(`no vsock for owner guests: ${e.message}`); }
const waitFor = (test, ms) => new Promise((ok) => { const t0 = Date.now(); const tick = () => test() || Date.now() - t0 > ms ? ok(test()) : setTimeout(tick, 50); tick(); });
async function ownerLaunch(name) {
  if (!key) throw new Error("this boot has no host key");
  checkName(name);
  const gname = `owner-${name}`;
  if (guests.has(gname)) throw new Error("that guest is running");
  if (KVM_GID === null) throw new Error("this machine has no KVM");
  const d = `${OWNER}/${name}`, f = (n) => `${d}/${n}`;
  for (const n of [...FILES, "spec.json"]) if (!fs.existsSync(f(n))) throw new Error(`no ${n}: put it first`);
  const cmdline = fs.readFileSync(f("cmdline"), "utf8").replace(/\n+$/, "");
  if (!cmdline || cmdline.length > 4096 || /[^\x20-\x7e]/.test(cmdline)) throw new Error("the command line is 1 to 4096 printable characters");
  const spec = validateSpec(JSON.parse(fs.readFileSync(f("spec.json"), "utf8")), { nproc: os.cpus().length });
  const busy = new Set([...guests.values()].flatMap((g) => g.ports || []));
  for (const p of [spec.frontPort, ...spec.routes]) if (busy.has(p)) throw new Error(`vsock port ${p} is another owner guest's`);
  if (freeMiB() < spec.memoryMiB + 1024) throw new Error(`not enough free memory for a ${spec.memoryMiB} MiB guest (${freeMiB()} MiB available)`);
  for (const n of ["kernel", "initrd"]) fs.copyFileSync(f(n), f(`${n}.boot`));
  const g = { launch: linuxHostLaunchDigest({ kernelSha256: fileSha256(f("kernel.boot")), initrdSha256: fileSha256(f("initrd.boot")), cmdlineSha256: sha256(Buffer.from(cmdline, "utf8")) }),
              deployment: ZERO_DEPLOYMENT, svn: 0, reports: 0, owner: true, ports: [spec.frontPort, ...spec.routes], cid: nextCid++, spec };
  try { fs.unlinkSync(f("report.sock")); } catch {}
  g.server = net.createServer((c) => {
    let buf = Buffer.alloc(0);
    c.on("data", (x) => { buf = Buffer.concat([buf, x]); while (buf.length >= 64) { const data = buf.subarray(0, 64); buf = buf.subarray(64);
      c.write(signLinuxHostReport({ launch: g.launch, deployment: g.deployment, data: Buffer.from(data), guestSvn: g.svn }, key.privateKey, key.publicKey)); g.reports++; } });
    c.on("error", () => {});
  });
  g.server.listen(f("report.sock"));
  const uid = nextUid++;
  fs.writeFileSync(f("console.log"), ""); fs.writeFileSync(f("relay.log"), "");
  for (const n of ["kernel.boot", "initrd.boot", "console.log", "relay.log", "report.sock"]) { own(f(n), uid, KVM_GID); if (n !== "report.sock") fs.chmodSync(f(n), /log$/.test(n) ? 0o600 : 0o400); }
  own(d, uid, 0); fs.chmodSync(d, 0o710);
  // the relays first: the guest's QEMU opens the volumes' NBD sockets as it starts
  const relayLog = fs.openSync(f("relay.log"), "a");
  g.relay = spawn(REHEARSAL ? process.env.ENCLAVE_VSOCKRELAY : "/usr/lib/enclave/vsockrelay", [...(REHEARSAL ? ["-loopback"] : []), ...relayArgs(spec, { cid: g.cid, dir: d, ownerCid: REHEARSAL ? 1 : OWNER_CID })],
    { stdio: ["ignore", relayLog, relayLog], ...asUser(uid), cwd: "/", env: { PATH: "/usr/bin:/bin" } });
  fs.closeSync(relayLog);
  const relayUp = await waitFor(() => g.relay.exitCode === null && spec.volumes.every((v) => fs.existsSync(f(`${v.serial}.nbd`))) &&
    fs.readFileSync(f("relay.log"), "utf8").split("\n").filter((l) => l.startsWith("vsockrelay: ")).length === 1 + spec.routes.length + spec.volumes.length, 5000);
  if (!relayUp) { g.relay.kill("SIGTERM"); g.server.close(); throw new Error(`the relays did not start: ${fs.readFileSync(f("relay.log"), "utf8").slice(-300)}`); }
  g.child = spawn("qemu-system-x86_64", ["-name", `enclave-owner-${name}`, "-sandbox", SANDBOX, "-machine", "q35,accel=kvm", "-cpu", "host", "-smp", String(spec.cpus), "-m", `${spec.memoryMiB}M`, "-nodefaults", "-display", "none", "-no-reboot",
    "-kernel", f("kernel.boot"), "-initrd", f("initrd.boot"), "-append", cmdline, "-serial", `file:${f("console.log")}`,
    "-device", "virtio-serial-pci", "-chardev", `socket,id=rep,path=${f("report.sock")}`, "-device", "virtserialport,chardev=rep,name=enclave.report", "-device", "virtio-rng-pci",
    ...ownerQemuArgs(spec, { cid: g.cid, dir: d })],
    { stdio: ["ignore", "inherit", "inherit"], ...asUser(uid), cwd: "/", env: { PATH: "/usr/bin:/bin" } });
  g.child.on("exit", (code) => { log(`owner guest ${name} ended (${code}) after ${g.reports} report(s)`); g.server.close(); g.relay.kill("SIGTERM"); g.ended = Date.now(); guests.delete(gname); });
  g.uid = uid;
  guests.set(gname, g);
  log(`owner guest ${name} started as user ${uid}, vsock CID ${g.cid}, sandboxed: launch ${g.launch.toString("hex")}`);
  return { launch: g.launch.toString("hex"), cid: g.cid, deployment: `0x${"0".repeat(64)}` };
}

// the TPM side of an attach, for the owner's own check of this host (enclave run verifies the host before it trusts a
// report signed by its key): tpm-evidence.sh in a directory of its own, so the agent's and the lease service's keys and
// sessions are untouched. "log" also hands back the firmware's boot log.
const TPM_CMDS = new Set(["keys", "activate", "quote", "log", "hostkey"]);
function ownerTpm(cmd, args = []) {
  if (!TPM_CMDS.has(cmd)) throw new Error("tpm: keys, activate, quote, log or hostkey");
  if (!Array.isArray(args) || args.length > 2 || args.some((a) => typeof a !== "string" || !/^[0-9a-f]{0,8192}$/.test(a))) throw new Error("tpm: arguments are lowercase hex");
  if (REHEARSAL) throw new Error("tpm: a rehearsal has no TPM");
  const out = execFileSync("/bin/sh", ["/usr/lib/enclave/tpm-evidence.sh", cmd, ...args], { timeout: 60000, maxBuffer: 16 << 20, env: { PATH: "/usr/bin:/bin", ENCLAVE_TPM_DIR: `${RUN}/owner-tpm` } }).toString();
  const lines = Object.fromEntries(out.trim().split("\n").filter(Boolean).map((l) => { const i = l.indexOf(" "); return i < 0 ? [l, ""] : [l.slice(0, i), l.slice(i + 1)]; }));
  return { lines, payload: cmd === "log" && lines.log ? fs.readFileSync(lines.log) : null };
}

// the owner port: the far end of the owner's system's virtio serial port "enclave.owner" (owner-guest.sh). One stream
// at a time, requests answered in order. Uploads come in chunks of at most MAX_PAYLOAD, each with its offset.
async function ownerOp(h, payload) {
  switch (h.op) {
    case "hello": return { hostKey: key ? key.publicKey.toString("hex") : null, owner: true };
    case "put": {
      checkName(h.name);
      if (!FILES.includes(h.file) && h.file !== "spec.json") throw new Error(`put: ${FILES.join(", ")} or spec.json`);
      const max = h.file === "spec.json" ? 64 << 10 : MAX_FILE[h.file];
      if (!Number.isInteger(h.offset) || h.offset < 0 || h.offset + payload.length > max) throw new Error(`put ${h.file}: at most ${max} bytes`);
      if (guests.has(`owner-${h.name}`)) throw new Error("that guest is running");
      const d = `${OWNER}/${h.name}`;
      if (h.offset === 0) { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); own(d, 0, 0); fs.chmodSync(d, 0o700); }
      const fd = fs.openSync(`${d}/${h.file}`, h.offset === 0 ? "w" : "r+", 0o600);
      try { if (fs.fstatSync(fd).size !== h.offset) throw new Error(`put ${h.file}: the file has ${fs.fstatSync(fd).size} bytes, not ${h.offset}`); fs.writeSync(fd, payload, 0, payload.length, h.offset); }
      finally { fs.closeSync(fd); }
      return { size: h.offset + payload.length, sha256: h.last ? fileSha256(`${d}/${h.file}`).toString("hex") : undefined };
    }
    case "launch": return await ownerLaunch(h.name);
    case "stop": { checkName(h.name); const g = guests.get(`owner-${h.name}`); if (g) g.child.kill("SIGTERM"); return { stopped: !!g }; }
    case "list": return { guests: [...guests].filter(([, g]) => g.owner).map(([n, g]) => ({ name: n.slice(6), launch: g.launch.toString("hex"), cid: g.cid, reports: g.reports, ports: g.ports })) };
    case "console": {
      checkName(h.name);
      const p = `${OWNER}/${h.name}/${h.file === "relay" ? "relay.log" : "console.log"}`, from = Number.isInteger(h.from) && h.from >= 0 ? h.from : 0;
      if (!fs.existsSync(p)) return { size: 0, running: guests.has(`owner-${h.name}`), payload: Buffer.alloc(0) };
      const size = fs.statSync(p).size, n = Math.max(0, Math.min(size - from, MAX_PAYLOAD - 1024)), b = Buffer.alloc(n);
      if (n) { const fd = fs.openSync(p, "r"); try { fs.readSync(fd, b, 0, n, from); } finally { fs.closeSync(fd); } }
      return { size, from, running: guests.has(`owner-${h.name}`), payload: b };
    }
    case "tpm": { const r = ownerTpm(h.cmd, h.args); return { lines: r.lines, payload: r.payload || undefined }; }
    default: throw new Error("no such op");
  }
}
function ownerPort() {
  try { fs.unlinkSync(`${RUN}/owner.sock`); } catch {}
  net.createServer((c) => {
    const rd = new FrameReader(); let idle = null, chain = Promise.resolve();
    c.on("data", (x) => {
      clearTimeout(idle); idle = setTimeout(() => rd.idle(), IDLE_MS);
      for (const { header, payload } of rd.push(x)) chain = chain.then(async () => {
        let out, body = Buffer.alloc(0);
        try { const r = await ownerOp(header, payload); if (r && Buffer.isBuffer(r.payload)) { body = r.payload; delete r.payload; } out = { ok: true, ...r }; }
        catch (e) { out = { ok: false, error: String(e.message).slice(0, 500) }; }
        out.id = header.id;
        try { c.write(encodeFrame(out, body)); } catch {}
      });
    });
    c.on("error", () => {});
  }).listen(`${RUN}/owner.sock`, () => { fs.chmodSync(`${RUN}/owner.sock`, 0o600); log("owner port ready"); });
}
ownerPort();

// ---- control: root's socket
try { fs.unlinkSync(`${RUN}/hostd.sock`); } catch {}
net.createServer((c) => {
  let s = "";
  c.on("data", (x) => { s += x; if (s.length > 4096) c.destroy(); const i = s.indexOf("\n"); if (i < 0) return;
    let out; try { const r = JSON.parse(s.slice(0, i));
      if (r.op === "launch") out = { ok: true, ...launch(r.name) };
      else if (r.op === "stop") { const g = guests.get(r.name); if (g) g.child.kill("SIGTERM"); out = { ok: true }; }
      else if (r.op === "list") out = { ok: true, hostKey: key ? key.publicKey.toString("hex") : null, guests: [...guests].map(([name, g]) => ({ name, launch: g.launch.toString("hex"), reports: g.reports })) };
      else out = { ok: false, error: "no such op" };
    } catch (e) { out = { ok: false, error: String(e.message).slice(0, 300) }; }
    c.end(JSON.stringify(out) + "\n"); });
  c.on("error", () => {});
}).listen(`${RUN}/hostd.sock`, () => { fs.chmodSync(`${RUN}/hostd.sock`, 0o600); log("ready"); });
process.on("SIGTERM", () => { for (const g of guests.values()) { g.child.kill("SIGTERM"); g.relay?.kill("SIGTERM"); } switchProc?.kill("SIGTERM"); setTimeout(() => process.exit(0), 1500); });
