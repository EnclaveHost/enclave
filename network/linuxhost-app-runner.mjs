// A Linux host starts one whole-VM app from its catalog version and admits it (docs/design/linux-shield-host.md, item 3
// of "Hosting apps"; LAB). This is the step between "the lease is mine" and "the route may be published": it does not
// read the ledger, claim anything or publish a route.
//
//   the version   a whole-VM version's config (snpVmExpectation): image {rootHash, cmdlineSha256, manifest} and
//                 the Linux entries of shield.launch, the launch digests the publisher says are boots of this image.
//   fetch         rpc/snp/image-fetch.mjs, by content address: a gateway can refuse or stall, it cannot substitute.
//   the check     the launch digest of what was fetched (kernel, initrd, the manifest's command line) must be one the
//                 version lists, BEFORE anything starts. The host service hashes what it boots again and the digest it
//                 answers with must be the same one. A version that lists no Shield launch for a Linux host is never started.
//   the launch    the files are handed to the host service (hostd.mjs) by name; only it starts guests.
//   admission     probeGuest over the guest's own front with linuxHostVm: the report must verify under the key of this
//                 boot (LinuxHostProof), for this deployment and a launch the version lists. The front's key has no
//                 certificate yet (it is asked for with the key this probe returns), so the probe takes nothing from
//                 the certificate (localAttestedKey): the report binds the key the connection presented. A guest that is not
//                 admitted in time is stopped; nothing is returned for it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fetchImage } from '../rpc/snp/image-fetch.mjs';
import { linuxHostLaunchDigest } from '../relay/linuxhost-report.mjs';
import { snpVmExpectation } from './snp-vm-app.mjs';
import { probeGuest } from './guest-probe.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest();
const fileSha256 = (p) => { const h = createHash('sha256'), fd = fs.openSync(p, 'r'), buf = Buffer.allocUnsafe(1 << 20); try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length)) > 0;) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); } return h.digest(); };
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/, DEPLOYMENT = /^0x[0-9a-f]{64}$/;
export const guestNameFor = (deploymentId) => 'a' + String(deploymentId).slice(2, 18);

/** What a version says about running on a Linux host, or a refusal. -> { expected, image } */
export function linuxHostPlan(versionConfig) {
  const expected = snpVmExpectation(versionConfig);
  if (!expected) throw new Error('the version is not a whole-VM app');
  if (!expected.linuxHost) throw new Error('the version lists no Enclave Shield launch for a Linux host');
  const image = JSON.parse(versionConfig).image;
  if (!image?.manifest) throw new Error('the version names no image manifest to fetch');
  return { expected, image };
}

/** The launch digest of a fetched image directory, as the host service will compute it. */
export function launchOfImage(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'IMAGE.json'), 'utf8'));
  if (typeof meta.cmdline !== 'string' || !meta.cmdline || meta.cmdline.length > 4096 || /[^\x20-\x7e]/.test(meta.cmdline)) throw new Error('the image has no usable command line');
  const digest = linuxHostLaunchDigest({ kernelSha256: fileSha256(path.join(dir, 'vmlinuz')), initrdSha256: fileSha256(path.join(dir, 'initrd.img')), cmdlineSha256: sha256(Buffer.from(meta.cmdline, 'utf8')) });
  return { cmdline: meta.cmdline, launchDigest: digest.toString('hex') };
}

/**
 * Fetch, check, start and admit one app. Resolves to { name, launchDigest, guestSvn, spkiSha256, frontPort } once the
 * guest's own report admitted it; throws, with the guest stopped, otherwise.
 *   hostd(op, name) -> the host service's answer   hostProof.get() -> this boot's attach session   policy -> {ekRoots, images}
 */
export async function runLinuxHostApp({ deploymentId, versionConfig, frontPort, imageDir, guestsDir = '/run/enclave/guests', gateways, maxBytes,
  hostd, hostProof, policy, hostname, memoryMiB, cpus, gpu = null, fetch = globalThis.fetch, probe = probeGuest, fetchImageImpl = fetchImage,
  open = (port) => new Promise((res, rej) => { const s = net.connect(port, '127.0.0.1', () => res(s)); s.once('error', rej); }),
  waitMs = 180_000, everyMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, log = () => {} }) {
  if (!DEPLOYMENT.test(deploymentId || '') || /^0x0{64}$/.test(deploymentId)) throw new Error('a deployment id is required');
  if (!Number.isInteger(frontPort) || frontPort < 1024 || frontPort > 65535) throw new Error('a loopback port for the guest\'s front is required');
  if (typeof hostd !== 'function' || !hostProof || !policy) throw new Error('the host service, this boot\'s proof and the policy are required');
  const { expected, image } = linuxHostPlan(versionConfig);
  const name = guestNameFor(deploymentId); if (!NAME.test(name)) throw new Error('bad guest name');
  // before a byte is fetched: a boot that cannot prove itself admits nobody
  await hostProof.get();
  await fetchImageImpl(image, imageDir, { gateways, maxBytes, fetch });
  const dir = path.join(imageDir, image.rootHash), { cmdline, launchDigest } = launchOfImage(dir);
  const listed = expected.linuxHost.find((e) => e.launchDigest === launchDigest);
  if (!listed) throw new Error(`the fetched image's launch ${launchDigest.slice(0, 16)}… is not one the version lists`);
  const g = path.join(guestsDir, name);
  fs.rmSync(g, { recursive: true, force: true }); fs.mkdirSync(g, { recursive: true, mode: 0o700 });
  for (const [from, to] of [['vmlinuz', 'kernel'], ['initrd.img', 'initrd'], ['root.img', 'root.img'], ['root.verity', 'root.verity']]) fs.copyFileSync(path.join(dir, from), path.join(g, to), fs.constants.COPYFILE_FICLONE);
  const put = (n, v) => fs.writeFileSync(path.join(g, n), String(v) + '\n', { mode: 0o600 });
  put('cmdline', cmdline); put('deployment', deploymentId); put('svn', listed.guestSvn); put('front-port', frontPort);
  if (memoryMiB) put('memory-mib', memoryMiB); if (cpus) put('cpus', cpus);
  // a share of a card: hostd gives the guest a vsock route to that card's Shield worker (hostd.mjs gpuShareArgs)
  if (gpu) {
    if (!Number.isInteger(gpu.card) || gpu.card < 0 || gpu.card > 15 || !Number.isInteger(gpu.milli) || gpu.milli < 1 || gpu.milli > 1000 || !Number.isInteger(gpu.vramMiB) || gpu.vramMiB < 1)
      throw new Error('a GPU share is a card 0-15, 1-1000 thousandths and its VRAM in MiB');
    put('gpu-share', `${gpu.card} ${gpu.milli} ${gpu.vramMiB}`);
  }
  const started = await hostd('launch', name);
  if (!started?.ok) throw new Error('the host service refused the launch: ' + (started?.error || 'no answer'));
  const stop = async (why) => { try { await hostd('stop', name); } catch { /* it is gone or going */ } fs.rmSync(g, { recursive: true, force: true }); throw new Error(why); };
  if (started.launch !== launchDigest) return stop('the host service booted another launch than the one checked');
  log(`guest ${name} started: launch ${launchDigest.slice(0, 16)}…, SVN ${listed.guestSvn}`);
  const deadline = now() + waitMs; let last = 'no answer';
  for (;;) {
    try {
      const hostSession = await hostProof.get();
      const r = await probe({ deploymentId, hostname: hostname || `${name}.invalid`, expected, openApp: () => open(frontPort), linuxHostVm: { policy, hostSession }, localAttestedKey: true });
      if (r?.verified === true && r.ready === true) return { name, launchDigest, guestSvn: listed.guestSvn, spkiSha256: r.spkiSha256, frontPort };
      last = 'the front is not ready';
    } catch (e) {
      last = String(e.message || e).slice(0, 200);
      // a refusal of the report is final; a front that is not up yet is waited for
      if (/whole-VM guest proof refused|binding mismatch|own boot is not admissible/.test(last)) return stop(`not admitted: ${last}`);
    }
    if (now() >= deadline) return stop(`not admitted in time: ${last}`);
    await sleep(everyMs);
  }
}
