// A Linux host's own proof of its boot, for its own agent (docs/design/linux-shield-host.md; LAB): the counterpart of
// shield-host-proof.mjs. Before the agent admits a whole-VM guest it must know, without asking any relay, that the
// host key the guest's report names is the key of THIS boot of an admitted host image. So it runs the attach exchange
// against its own TPM with a nonce, a credential and a transport key it makes itself, judges the answer with the
// relay's verifier and the operator's policy, and keeps the session for a short time. network/linuxhost-vm-app.mjs
// (verifyLinuxHostVmProof) and network/guest-probe.mjs (linuxHostVm) take that session.
//
//   tpm(cmd)    runs linux/host/tpm-evidence.sh and returns its lines (keys, activate, quote, log, hostkey)
//   readLog(p)  the firmware log's bytes
//   policy      { ekRoots, images, ekRootPins? }: which TPM makers and which host images this operator admits
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { makeCredential, ekPublicFrom } from '../relay/vbs-credential.mjs';
import { tpmNameOf } from '../relay/vbs-verify.mjs';
import { verifyLinuxHostEvidence } from '../relay/linuxhost-verify.mjs';
import { linuxHostKeys, buildLinuxHostFrame } from '../linux/host/linuxhost-evidence.mjs';

export class LinuxHostProof {
  constructor({ tpm, readLog, policy, now = Date.now, ttlMs = 30000 }) {
    if (typeof tpm !== 'function' || typeof readLog !== 'function' || !policy?.ekRoots || !Array.isArray(policy.images) || !policy.images.length)
      throw new Error('a TPM, the firmware log and an explicit policy (TPM roots, admitted host images) are required');
    Object.assign(this, { tpm, readLog, policy, now, ttlMs }); this.pending = null; this.current = null;
  }
  // the current session, collected again when the kept one is older than ttlMs; one collection at a time
  async get() {
    if (this.current && this.current.expiresAt > this.now()) return this.current.session;
    if (this.pending) return this.pending;
    this.pending = this.collect().finally(() => { this.pending = null; });
    return this.pending;
  }
  async collect() {
    const startedAt = this.now();
    const keys = await linuxHostKeys(this.tpm);
    const ekCert = Buffer.from(keys.ek, 'base64'), aikName = tpmNameOf(Buffer.from(keys.aikPub, 'base64'));
    if (!aikName.equals(Buffer.from(keys.aikName, 'base64'))) throw new Error('the quoting key name is not that of the quoting key');
    const nonce = randomBytes(32), expectedCredential = randomBytes(32), key = generateKeyPairSync('ed25519'), spki = key.publicKey.export({ format: 'der', type: 'spki' });
    const { credentialBlob, secret } = makeCredential(ekPublicFrom(ekCert), aikName, expectedCredential);
    const frame = await buildLinuxHostFrame({ nonce, credentialBlob, secret, spki, privateKey: key.privateKey, tpm: this.tpm, readLog: this.readLog, statement: { self: true } });
    const session = { evidence: JSON.parse(Buffer.from(frame.rad.body, 'base64').toString('utf8')), nonce, transportKeySpki: spki, expectedCredential, mintedFor: { ekCert, aikName } };
    const verdict = verifyLinuxHostEvidence(session, this.policy);
    if (!verdict.ok || !verdict.admissible || !verdict.boot?.hostKey) throw new Error('this host\'s own boot is not admissible: ' + (verdict.reasons || []).join('; '));
    if (startedAt + this.ttlMs <= this.now()) throw new Error('the host proof expired while it was collected');
    this.current = { session, hostKey: verdict.boot.hostKey, image: verdict.boot.image, expiresAt: startedAt + this.ttlMs };
    return session;
  }
}
