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
import { judgeLinuxHostLaunchReport, linuxHostVmUserData, validLinuxHostLaunch, LINUXHOST_VM_FORMAT } from '../relay/linuxhost-report.mjs';
import { wholeVmRuntimeId } from './snp-vm-app.mjs';
export { validLinuxHostLaunch, linuxHostVmUserData, LINUXHOST_VM_FORMAT };

// The report against the version's launch identities, under a host key the CALLER authenticated from a verified
// host boot. -> { ok: true, measurement, guestSvn } | { ok: false, reason }
// `expected` is the version's expectation (snpVmExpectation: its linuxHost list and the runtime id over every list);
// `launch` alone is accepted for a caller that holds only the list. The judgement itself is relay/linuxhost-report.mjs
// judgeLinuxHostLaunchReport, the one implementation a relay's tenant lane uses too.
export function judgeLinuxHostVmReport(doc, spki, nonce, { deploymentId, expected, launch, hostKey } = {}) {
  const no = (reason) => ({ ok: false, reason });
  try {
    if (expected !== undefined) {
      if (!expected || !validLinuxHostLaunch(expected.linuxHost) || wholeVmRuntimeId(expected) !== expected.runtimeId) return no('the version publishes no Linux host launch identity, or it is not the expected runtime');
      launch = expected.linuxHost;
    }
    return judgeLinuxHostLaunchReport(doc, spki, nonce, { deploymentId, launch, hostKey });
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
