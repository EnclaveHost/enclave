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
//                through QEMU's address translation), memory-mib and cpus.
//   a guest      /run/enclave/guests/NAME/{kernel,initrd,cmdline,deployment[,svn]} put there by whoever asks for the
//                launch. hostd hashes the three files itself, starts QEMU with exactly those files, and remembers the
//                launch digest and deployment for that process. The guest reaches hostd through a virtio serial port
//                ("enclave.report"): it writes 64 bytes, it gets a 240-byte report back. Which guest is asking is
//                which socket, never anything the guest says.
//   control      /run/enclave/hostd.sock, root only, one JSON line: {"op":"launch"|"stop"|"list","name":...}
//   confinement  each guest's QEMU runs as a user id of its own (no account, no home, nothing else owned by it), in the
//                group that may open /dev/kvm, under QEMU's seccomp sandbox (no new privileges, no child processes,
//                no obsolete or resource-control calls). Its files are that user's alone. A guest is refused when the
//                host would be left with less than a gigabyte of free memory.
// Not yet: tenant images from the network, a tenant's own network policy, CPU limits.
import { generateKeyPairSync, createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { signLinuxHostReport, linuxHostLaunchDigest } from "./linuxhost-report.mjs";

const RUN = "/run/enclave", GUESTS = `${RUN}/guests`, KEY_PCR = 15, KEY_DOMAIN = "enclave-linux-host-key-v1\n";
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
  g.child.on("exit", (code) => { log(`guest ${name} ended (${code}) after ${g.reports} report(s)`); g.server.close(); guests.delete(name); });
  guests.set(name, g);
  g.uid = uid;
  log(`guest ${name} started as user ${uid}, sandboxed: launch ${g.launch.toString("hex")}, deployment ${dep}`);
  return { launch: g.launch.toString("hex"), deployment: dep };
}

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
process.on("SIGTERM", () => { for (const g of guests.values()) g.child.kill("SIGTERM"); setTimeout(() => process.exit(0), 1500); });
