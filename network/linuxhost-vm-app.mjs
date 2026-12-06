// A whole-VM app on a Linux host without a confidential processor (docs/design/linux-shield-host.md, stage 3): the
// same app image as on the other host types, started by the measured host image with a kernel, an initrd and a
// command line, and vouched for by that host's report (relay/linuxhost-report.mjs). LAB: nothing calls this yet and
// no catalog version lists a Linux host launch.
//
// The guest's fresh document has format "linux-host-vm-v1" and carries the host's report. It is accepted when
//   - the report is signed by the host key of a host boot the caller authenticated (TPM quote, credential, firmware
//     log, the key as PCR 15's one extension: relay/linuxhost-verify.mjs), never by a key the guest or its document
//     names;
//   - its launch digest is one the app's version lists for this platform, at that entry's guest SVN or above;
//   - its deployment is the one asked about (the host sets it at launch);
//   - its 64 bytes of data are sha256(the TLS key this connection presented || the nonce just sent), then 32 zero bytes.
// What it does not show is what this tier never shows: that the host cannot read the guest. The host's boot is
// attested and the host is not excluded.
import { createHash } from 'node:crypto';
import { verifyLinuxHostEvidence } from '../relay/linuxhost-verify.mjs';
import { verifyLinuxHostReport, LINUXHOST_REPORT_BYTES } from '../relay/linuxhost-report.mjs';
import { validLinuxHostLaunch, wholeVmRuntimeId } from './snp-vm-app.mjs';
export { validLinuxHostLaunch };

export const LINUXHOST_VM_FORMAT = 'linux-host-vm-v1';
const DEPLOYMENT = /^0x[0-9a-f]{64}$/;

// the 64 bytes the guest asks its host to sign
export function linuxHostVmUserData(spki, nonce) {
  return Buffer.concat([createHash('sha256').update(spki).update(nonce).digest(), Buffer.alloc(32)]);
}

// The report against the version's launch identities, under a host key the CALLER authenticated from a verified
// host boot. -> { ok: true, measurement, guestSvn } | { ok: false, reason }
// `expected` is the version's expectation (snpVmExpectation: its linuxHost list and the runtime id over every list);
// `launch` alone is accepted for a caller that holds only the list.
export function judgeLinuxHostVmReport(doc, spki, nonce, { deploymentId, expected, launch, hostKey } = {}) {
  const no = (reason) => ({ ok: false, reason });
  try {
    if (!Buffer.isBuffer(spki) || spki.length < 32 || spki.length > 4096 || !Buffer.isBuffer(nonce) || nonce.length !== 32) return no('actual TLS SPKI and fresh nonce required');
    if (!DEPLOYMENT.test(deploymentId || '') || /^0x0{64}$/.test(deploymentId)) return no('a whole-VM report is judged only against a named deployment');
    if (expected !== undefined) {
      if (!expected || !validLinuxHostLaunch(expected.linuxHost) || wholeVmRuntimeId(expected) !== expected.runtimeId) return no('the version publishes no Linux host launch identity, or it is not the expected runtime');
      launch = expected.linuxHost;
    }
    if (!validLinuxHostLaunch(launch)) return no('the version publishes no Linux host launch identity');
    if (doc?.format !== LINUXHOST_VM_FORMAT) return no('not a Linux host whole-VM document');
    if (typeof doc.report !== 'string' || doc.report.length > 400 || !/^[A-Za-z0-9+/]+={0,2}$/.test(doc.report)) return no('no report');
    const raw = Buffer.from(doc.report, 'base64');
    if (raw.length !== LINUXHOST_REPORT_BYTES) return no('no report');
    const r = verifyLinuxHostReport(raw, hostKey);
    if (!r.ok) return no(r.reason);
    if ('0x' + r.deployment !== deploymentId) return no('the report is for another deployment');
    if (!r.data.equals(linuxHostVmUserData(spki, nonce))) return no('the report does not bind this connection and nonce');
    const entry = launch.find((e) => e.launchDigest === r.launch);
    if (!entry) return no('the launch digest is not one the version lists');
    if (!(r.guestSvn >= entry.guestSvn)) return no("guest SVN below the version's");
    return { ok: true, measurement: r.launch, guestSvn: r.guestSvn };
  } catch (e) { return no(e.message); }
}

// The guest's answer judged against a host's complete authenticated attach: hostSession is what
// verifyLinuxHostEvidence takes ({ evidence, nonce, transportKeySpki, expectedCredential, mintedFor }), policy the
// operator's { ekRoots, images } (which host images are admitted; the launch list is the catalog version's).
export function verifyLinuxHostVmProof(doc, spki, nonce, { deploymentId, expected, launch, hostSession, policy } = {}) {
  const no = (reason) => ({ ok: false, reason });
  try {
    if (!policy || !Array.isArray(policy.images) || !policy.images.length || !policy.ekRoots) return no('explicit TPM roots and admitted host images are required');
    if (!hostSession) return no('a complete authenticated host session is required');
    const host = verifyLinuxHostEvidence(hostSession, { ekRoots: policy.ekRoots, ekRootPins: policy.ekRootPins, images: policy.images, now: policy.now, ...(policy.labTpmMakers ? { labTpmMakers: policy.labTpmMakers } : {}) });
    if (!host.ok || !host.admissible || !host.boot?.hostKey) return no('host boot verification failed: ' + host.reasons.join('; '));
    // the key comes only from the attach the TPM checks just authenticated
    return judgeLinuxHostVmReport(doc, spki, nonce, { deploymentId, expected, launch, hostKey: Buffer.from(host.boot.hostKey, 'hex') });
  } catch (e) { return no(e.message); }
}
