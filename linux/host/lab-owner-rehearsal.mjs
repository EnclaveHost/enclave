// linux/host/lab-owner-rehearsal.mjs - LAB: the owner path of a Linux Shield host (docs/design/linux-shield-local-run.md)
// rehearsed on one ordinary machine, as an ordinary user. It starts the image's own hostd in its rehearsal mode (not
// root: state under a scratch directory, a stand-in TPM on PATH, the owner is this machine over vsock loopback), joins a
// pseudo-terminal to hostd's owner socket in place of the virtio port, uploads a guest image built with
// ENCLAVE_LAUNCH=linux-host, launches it, and judges its attestation document through the front relay with the same
// verifier enclave local connect uses, under the host key hostd announces. Proves the wire, the relays, the guest's
// report port and the verdict; proves nothing about a TPM or a real host (no attach is made).
//   node linux/host/lab-owner-rehearsal.mjs --image app.cpio.gz --bundle app.bundle --relay vsockrelay --fwd fwd [--work DIR]
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), repo = path.resolve(here, '..', '..');
const args = process.argv.slice(2), opt = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const image = path.resolve(opt('--image')), bundle = path.resolve(opt('--bundle')), relay = path.resolve(opt('--relay')), fwdBin = path.resolve(opt('--fwd'));
const W = path.resolve(opt('--work', fs.mkdtempSync(path.join(os.tmpdir(), 'owner-rehearsal-'))));
const kernel = opt('--kernel', '/boot/vmlinuz-linux'), cmdline = opt('--cmdline', 'console=ttyS0 rdinit=/init loglevel=3');
const say = (m) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kids = [];
process.on('unhandledRejection', (e) => { console.log(`FAILED: ${e.stack || e}`); for (const k of kids) try { k.kill('SIGTERM'); } catch {} process.exit(1); });
const done = (code) => { for (const k of kids) try { k.kill('SIGTERM'); } catch {} spawnSync('sleep', ['0.8']); process.exit(code); };

// the stand-in TPM: PCR 15 starts empty and takes one extension, as on a fresh boot
const bin = path.join(W, 'bin'), run = path.join(W, 'run');
fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(run, { recursive: true });
fs.writeFileSync(path.join(bin, 'tpm2_pcrread'), `#!/bin/sh\nv=$(cat "${W}/pcr15" 2>/dev/null || printf '%064d' 0)\nprintf 'sha256:\\n  15: 0x%s\\n' "$v"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'tpm2_pcrextend'), `#!/usr/bin/env python3\nimport sys,hashlib,os\nf="${W}/pcr15"\nold=bytes.fromhex(open(f).read().strip()) if os.path.exists(f) else bytes(32)\nnew=bytes.fromhex(sys.argv[1].split("=")[1])\nopen(f,"w").write(hashlib.sha256(old+new).hexdigest())\n`, { mode: 0o755 });
fs.rmSync(path.join(W, 'pcr15'), { force: true });

// hostd as the image lays it out: its own directory with the report format beside it (linux/host/image/build.sh)
const lib = path.join(W, 'lib'); fs.mkdirSync(lib, { recursive: true });
for (const f of ['hostd.mjs', 'owner-port.mjs']) fs.copyFileSync(path.join(here, 'image', 'tree', 'usr', 'lib', 'enclave', f), path.join(lib, f));
fs.copyFileSync(path.join(repo, 'relay', 'linuxhost-report.mjs'), path.join(lib, 'linuxhost-report.mjs'));
const hostdLog = fs.openSync(path.join(W, 'hostd.log'), 'w');
const hostd = spawn(process.execPath, [path.join(lib, 'hostd.mjs')], { stdio: ['ignore', hostdLog, hostdLog],
  env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ENCLAVE_HOSTD_RUN: run, ENCLAVE_VSOCKRELAY: relay } });
kids.push(hostd);
for (let i = 0; i < 100 && !fs.existsSync(path.join(run, 'owner.sock')); i++) await sleep(100);
if (!fs.existsSync(path.join(run, 'owner.sock'))) { say(`hostd did not start:\n${fs.readFileSync(path.join(W, 'hostd.log'), 'utf8')}`); done(1); }
say('hostd up (rehearsal mode)');
// the owner port: a pseudo-terminal joined to hostd's owner socket, as QEMU joins the virtio port to it
const pty = path.join(W, 'owner-port');
const socat = spawn('socat', [`PTY,link=${pty},raw,echo=0`, `UNIX-CONNECT:${path.join(run, 'owner.sock')}`], { stdio: 'ignore' });
kids.push(socat);
for (let i = 0; i < 50 && !fs.existsSync(pty); i++) await sleep(100);
// a virtio port is a plain byte stream: the terminal's line discipline must not touch the bytes
execFileSync('stty', ['-F', pty, 'raw', '-echo', '-icanon', '-opost', '-isig', '-ixon', '-ixoff', 'min', '1', 'time', '0']);

const LH = await import(path.join(repo, 'cli', 'linuxhost-local.mjs'));
const port = await LH.OwnerPort.open(pty);
const hello = await port.op({ op: 'hello' });
if (!/^[0-9a-f]{64}$/.test(hello.hostKey || '')) { say(`no host key: ${JSON.stringify(hello)}`); done(1); }
say(`host key ${hello.hostKey.slice(0, 16)}…`);
const kb = fs.readFileSync(kernel), ib = fs.readFileSync(image);
const launch = await LH.launchDigest(kb, ib, cmdline);
const frontPort = 20443 + Math.floor(Math.random() * 1000);
await port.put('rehearsal', 'kernel', kb); await port.put('rehearsal', 'initrd', ib, say); await port.put('rehearsal', 'cmdline', Buffer.from(cmdline));
// a disk on the owner's side as a model volume is served (qemu-nbd on loopback TCP behind local-forward), reached by the
// guest's QEMU through hostd's unix-socket relay; the guest is not asked to mount it (its measured table names none),
// so this checks the path QEMU opens at start, with a pattern the guest's console can show is the owner's bytes
const vol = path.join(W, 'vol.img'), vport = 19700 + Math.floor(Math.random() * 200), tport = 30809 + Math.floor(Math.random() * 200), serial = 'mv0123456789abcdef01';
fs.writeFileSync(vol, Buffer.alloc(16 << 20, 0x5a));
kids.push(spawn('qemu-nbd', ['--read-only', '--persistent', '--shared=4', '--format=raw', '--bind=127.0.0.1', `--port=${tport}`, vol], { stdio: 'ignore' }));
const lfLog = fs.openSync(path.join(W, 'local-forward.log'), 'w');
kids.push(spawn(opt('--local-forward'), ['-cid', '1', '-route', `${vport}=127.0.0.1:${tport}`], { stdio: ['ignore', lfLog, lfLog] }));
await sleep(700);
await port.put('rehearsal', 'spec.json', Buffer.from(JSON.stringify({ memoryMiB: 768, cpus: 1, frontPort, routes: [], volumes: [{ serial, port: vport }] })));
const l = await port.op({ op: 'launch', name: 'rehearsal' });
say(`launched: cid ${l.cid}, launch ${l.launch.slice(0, 16)}… (${l.launch === launch ? 'the one computed here' : 'NOT the one computed here: ' + launch.slice(0, 16)})`);
if (l.launch !== launch) done(1);
let at = 0, text = '';
for (let t0 = Date.now(); !/DOM serving vsock=443/.test(text); ) {
  const r = await port.request({ op: 'console', name: 'rehearsal', from: at }); at += r.payload.length; text += r.payload.toString('latin1');
  if (!r.header.running || Date.now() - t0 > 120000) { say(`the guest did not come up:\n${text.split('\n').slice(-25).join('\n')}\n--- relay:\n${fs.readFileSync(path.join(run, 'owner', 'rehearsal', 'relay.log'), 'utf8')}`); done(1); }
  await sleep(1000);
}
say(`guest serving; console lines: ${text.split('\n').filter((x) => /Linux Shield host|DOM release|DOM serving/.test(x)).join(' | ')}`);
const rl = fs.readFileSync(path.join(run, 'owner', 'rehearsal', 'relay.log'), 'utf8');
say(`volume relay: ${/unix:.*\.nbd=vsock/.test(rl) ? 'listening' : 'MISSING'}; errors: ${rl.split('\n').filter((x) => /dial|refused/.test(x)).length}; QEMU opened the NBD disk (the guest started with it)`);
// the front: this machine's fwd, over vsock loopback to hostd's relay, which dials the guest's port 443
const fwdLogF = path.join(W, 'fwd.log'), fl = fs.openSync(fwdLogF, 'w');
kids.push(spawn(fwdBin, ['-cid', '1', '-port', String(frontPort)], { stdio: ['ignore', fl, fl] }));
let m = null; for (let i = 0; i < 50 && !m; i++) { await sleep(100); m = /FWD listening 127\.0\.0\.1:(\d+)/.exec(fs.readFileSync(fwdLogF, 'utf8')); }
const C = await import(path.join(repo, 'cli', 'connect.mjs'));
const appSha = execFileSync(path.join(os.homedir(), '.cache', 'enclave', 'run', 'bin', 'bundle'), ['id', bundle]).toString().trim();
const verify = C.composeVerifier({ linuxHost: await LH.linuxHostGuestVerifier({ hostKey: Buffer.from(hello.hostKey, 'hex'), launch, appSha }) });
const c = await C.startConnect({ host: '127.0.0.1', port: Number(m[1]), servername: '127.0.0.1', verify, listen: { host: '127.0.0.1', port: 0 }, log: say, relocate: async () => null, describe: () => ({}), localFiles: {} });
const v = c.attestation().verdict;
say(`verdict: ${JSON.stringify(v)}`);
const res = await fetch(c.url); say(`GET / through the verified proxy: ${res.status} ${(await res.text()).slice(0, 80).replace(/\s+/g, ' ')}`);
// and a wrong host key is refused (the verdict is the host key's, not the document's)
const wrong = C.composeVerifier({ linuxHost: await LH.linuxHostGuestVerifier({ hostKey: createHash('sha256').update('another boot').digest(), launch, appSha }) });
try { const c2 = await C.startConnect({ host: '127.0.0.1', port: Number(m[1]), servername: '127.0.0.1', verify: wrong, listen: { host: '127.0.0.1', port: 0 }, log: () => {}, relocate: async () => null, describe: () => ({}), localFiles: {} });
  say(`UNEXPECTED: another host key passed: ${JSON.stringify(c2.attestation().verdict)}`); c2.stop(); done(1); }
catch (e) { say(`another host key refused: ${e.message.slice(0, 120)}`); }
c.stop();
await port.op({ op: 'stop', name: 'rehearsal' }); port.close();
say(v.ok ? 'REHEARSAL PASSED' : 'REHEARSAL FAILED'); done(v.ok ? 0 : 1);
