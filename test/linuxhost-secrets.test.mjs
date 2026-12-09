// A deployment's secrets released to its whole-VM guest on a Linux Shield host (relay/linuxhost-secrets.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createLinuxHostSecretRelease, linuxHostReleaseData } from "../relay/linuxhost-secrets.mjs";
import { signLinuxHostReport, linuxHostVmUserData } from "../relay/linuxhost-report.mjs";
import { signingKeyFromSeed, ed25519RawPublic, openRelease, verifyResponse, x25519PrivateKey, rawPublicOf } from "../relay/secrets-release.mjs";

const ID = "0x" + "f9".repeat(32), OTHER = "0x" + "aa".repeat(32), HOST_ID = "0x" + "ad".repeat(32), OWNER = "0x" + "0b".repeat(20);
const APP = "8e".repeat(32), LAUNCH = "20".repeat(32);
const host = generateKeyPairSync("ed25519"), HOSTKEY = Buffer.from(host.publicKey.export({ format: "jwk" }).x, "base64url");
const RELEASE_KEY = signingKeyFromSeed(randomBytes(32));
const SECRETS = { KVMBOX_OWNER_PASSWORD: "the owner's own" };

function world(o = {}) {
  let t = 1_800_000_000_000;
  const w = {
    now: () => t, tick: (ms) => { t += ms; },
    row: { name: "nucbox", mode: "linux-host", id: HOST_ID },
    info: { mode: "linux-host", keyFp: "k1", linuxHost: { boot: { hostKey: HOSTKEY.toString("hex") }, firmware: { pinned: true, optionRoms: true } } },
    dep: { id: ID, active: true, isPublic: true, gpuMilli: 0, cpuMilli: 170, owner: OWNER, runner: HOST_ID, leaseUntil: 1_800_000_600,
           appRef: `catalog://0x${APP}/3`, configCid: "" },
    version: { config: JSON.stringify({ runtime: "sev-snp-vm", image: { rootHash: "ab".repeat(32) }, shield: { launch: [{ launchDigest: LAUNCH, guestSvn: 1 }] } }), approval: 1 },
    served: true, read: 0, ...o,
  };
  w.relay = createLinuxHostSecretRelease({
    hub: { origins: () => [w.row], info: () => w.info }, confirmRow: async () => ({ ...w.dep }),
    readCatalog: async () => ({ app: { active: true }, version: { ...w.version } }), servesOwner: () => w.served,
    signingKey: () => RELEASE_KEY, enabled: o.enabled ?? true, now: w.now, log: () => {} });
  w.readSecrets = () => { w.read++; return { env: SECRETS, rev: 4 }; };
  return w;
}

// the guest's side: a challenge, a fresh seal key, its host's report over the release binding
async function ask(w, { id = ID, launch = LAUNCH, svn = 1, signer = host, data = null, reportFor = ID } = {}) {
  const { challenge } = w.relay.challenge({ id });
  const seal = generateKeyPairSync("x25519"), sealKey = rawPublicOf(seal.privateKey);
  const ch = Buffer.from(challenge, "base64");
  const report = signLinuxHostReport({ launch: Buffer.from(launch, "hex"), deployment: Buffer.from(reportFor.slice(2), "hex"),
    data: data || linuxHostReleaseData({ id, challenge: ch, sealKey }), guestSvn: svn }, signer.privateKey, HOSTKEY);
  const body = { id, challenge, sealKey: sealKey.toString("base64"), report: report.toString("base64") };
  return { body, seal, ch, sealKey, go: () => w.relay.release(body, w.readSecrets) };
}

test("the guest gets its secrets sealed to its own key, signed by the relay's release key", async () => {
  const w = world(), q = await ask(w);
  const r = await q.go();
  assert.ok(verifyResponse({ publicKey: ed25519RawPublic(RELEASE_KEY), sig: Buffer.from(r.sig, "base64"), id: ID, ticket: q.ch, sealKey: q.sealKey, sealed: Buffer.from(r.sealed, "base64") }));
  const plain = JSON.parse(openRelease({ id: ID, ticket: q.ch, sealPrivateKey: q.seal.privateKey, sealed: Buffer.from(r.sealed, "base64") }).toString());
  assert.deepEqual(plain.secrets, SECRETS); assert.equal(plain.id, ID);
});

test("a challenge is used once, for its own deployment, before it expires", async () => {
  const w = world(), q = await ask(w);
  await q.go();
  await assert.rejects(q.go(), /unknown, expired or used challenge/);
  const other = await ask(w); other.body.id = OTHER;
  await assert.rejects(other.go(), /issued for another deployment/);
  const late = await ask(w); w.tick(121_000);
  await assert.rejects(late.go(), /expired/);
});

test("the report must be this host's, for this deployment, a listed launch, and bind this release", async () => {
  const cases = [
    [{ signer: generateKeyPairSync("ed25519") }, /signature is not the host key's/],
    [{ reportFor: OTHER }, /another deployment/],
    [{ launch: "99".repeat(32) }, /not one the version lists/],
    [{ svn: 0 }, /SVN is below/],
    [{ data: linuxHostVmUserData(Buffer.alloc(44, 1), randomBytes(32)) }, /does not bind this release/],   // the public attestation's binding
  ];
  for (const [opts, why] of cases) { const w = world(), q = await ask(w, opts); await assert.rejects(q.go(), why); assert.equal(w.read, 0, "no secret read on a refusal"); }
  // a report over another seal key than the one presented
  const w = world(), q = await ask(w); q.body.sealKey = randomBytes(32).toString("base64");
  await assert.rejects(q.go(), /does not bind this release/); assert.equal(w.read, 0);
});

test("the host must hold the lease and have its firmware pinned, option ROMs included", async () => {
  const refuse = async (o, why) => { const w = world(o), q = await ask(w); await assert.rejects(q.go(), why); assert.equal(w.read, 0); };
  await refuse({ dep: { ...world().dep, runner: "0x" + "00".repeat(32) } }, /not leased to a Linux Shield host/);
  await refuse({ dep: { ...world().dep, leaseUntil: 1 } }, /no live lease/);
  await refuse({ dep: { ...world().dep, active: false } }, /not active/);
  await refuse({ info: { ...world().info, linuxHost: { ...world().info.linuxHost, firmware: null } } }, /firmware is not pinned/);
  await refuse({ info: { ...world().info, linuxHost: { ...world().info.linuxHost, firmware: { pinned: true, optionRoms: false } } } }, /firmware is not pinned/);
});

test("only a deployment that chose this tier: named linux-host-vm, or its owner is the host's own", async () => {
  const w = world({ served: false });
  await assert.rejects((await ask(w)).go(), /did not choose a Linux Shield host/);
  const named = world({ served: false, dep: { ...world().dep, configCid: JSON.stringify({ isolation: { require: "linux-host-vm" } }) } });
  assert.ok((await (await ask(named)).go()).sealed);
  const owners = world({ served: true });
  assert.ok((await (await ask(owners)).go()).sealed);
});

test("the version must be approved, whole-VM and list a Linux launch; off unless enabled", async () => {
  const refuse = async (o, why) => { const w = world(o), q = await ask(w); await assert.rejects(q.go(), why); };
  await refuse({ version: { ...world().version, approval: 0 } }, /not approved/);
  await refuse({ version: { ...world().version, config: JSON.stringify({ wasi: "0.2" }) } }, /not a whole-VM app/);
  await refuse({ version: { ...world().version, config: JSON.stringify({ runtime: "sev-snp-vm", image: { rootHash: "ab".repeat(32) }, shield: { launch: [{ bootDigest: "cd".repeat(32), guestSvn: 1 }] } }) } }, /no Enclave Shield launch for a Linux host/);
  const off = world({ enabled: false });
  assert.throws(() => off.relay.challenge({ id: ID }), /not enabled/);
});

test("the lease holder is found by the registry id a claim records, in the relay's live rows, not the hub's tunnel id", async () => {
  // the hub's own rows name a tunnel "tunnel:<name>"; the deployment's runner is the registry endpoint id
  const w = world(), live = [{ name: "nucbox", mode: "linux-host", id: HOST_ID }];
  const make = (o) => createLinuxHostSecretRelease({ hub: { origins: () => [{ name: "nucbox", mode: "linux-host", id: "tunnel:nucbox" }], info: () => w.info },
    confirmRow: async () => ({ ...w.dep }), readCatalog: async () => ({ app: { active: true }, version: { ...w.version } }), servesOwner: (row) => row === live[0],
    signingKey: () => RELEASE_KEY, enabled: true, now: w.now, log: () => {}, ...o });
  const go = async (relay) => { const { challenge } = relay.challenge({ id: ID }), seal = generateKeyPairSync("x25519"), sealKey = rawPublicOf(seal.privateKey);
    const report = signLinuxHostReport({ launch: Buffer.from(LAUNCH, "hex"), deployment: Buffer.from(ID.slice(2), "hex"),
      data: linuxHostReleaseData({ id: ID, challenge: Buffer.from(challenge, "base64"), sealKey }), guestSvn: 1 }, host.privateKey, HOSTKEY);
    return relay.release({ id: ID, challenge, sealKey: sealKey.toString("base64"), report: report.toString("base64") }, w.readSecrets); };
  await assert.rejects(go(make({})), /not leased to a Linux Shield host/);   // the hub's rows alone never match a runner
  assert.ok((await go(make({ rows: () => live }))).sealed);                  // the live rows do, and the owner check sees that row
});

test("the version's config is read through the config reader: the catalog reader states none", async () => {
  // measurement-predict.mjs catalogReader returns {cid, memMb, ports, approval, yanked} and no config
  const w = world(), bare = { approval: 1 };
  const make = (o) => createLinuxHostSecretRelease({ hub: { origins: () => [w.row], info: () => w.info }, confirmRow: async () => ({ ...w.dep }),
    readCatalog: async () => ({ app: { active: true }, version: { ...bare } }), servesOwner: () => true, signingKey: () => RELEASE_KEY, enabled: true, now: w.now, log: () => {}, ...o });
  const go = async (relay) => { const { challenge } = relay.challenge({ id: ID }), seal = generateKeyPairSync("x25519"), sealKey = rawPublicOf(seal.privateKey);
    const report = signLinuxHostReport({ launch: Buffer.from(LAUNCH, "hex"), deployment: Buffer.from(ID.slice(2), "hex"),
      data: linuxHostReleaseData({ id: ID, challenge: Buffer.from(challenge, "base64"), sealKey }), guestSvn: 1 }, host.privateKey, HOSTKEY);
    return relay.release({ id: ID, challenge, sealKey: sealKey.toString("base64"), report: report.toString("base64") }, w.readSecrets); };
  await assert.rejects(go(make({})), /not a whole-VM app/);
  assert.ok((await go(make({ readConfig: async () => ({ config: w.version.config }) }))).sealed);
  await assert.rejects(go(make({ readConfig: async () => { throw new Error("quorum"); } })), /config could not be read/);
});

test("a host that attaches again, or a deployment that changes, during the release stops it", async () => {
  const w = world(), q = await ask(w);
  const hub = { origins: () => [w.row], info: (() => { let n = 0; return () => (n++ ? { ...w.info, keyFp: "k2" } : w.info); })() };
  const relay = createLinuxHostSecretRelease({ hub, confirmRow: async () => ({ ...w.dep }), readCatalog: async () => ({ app: { active: true }, version: { ...w.version } }),
    servesOwner: () => true, signingKey: () => RELEASE_KEY, enabled: true, now: w.now, log: () => {} });
  const { challenge } = relay.challenge({ id: ID }), seal = generateKeyPairSync("x25519"), sealKey = rawPublicOf(seal.privateKey);
  const report = signLinuxHostReport({ launch: Buffer.from(LAUNCH, "hex"), deployment: Buffer.from(ID.slice(2), "hex"),
    data: linuxHostReleaseData({ id: ID, challenge: Buffer.from(challenge, "base64"), sealKey }), guestSvn: 1 }, host.privateKey, HOSTKEY);
  await assert.rejects(relay.release({ id: ID, challenge, sealKey: sealKey.toString("base64"), report: report.toString("base64") }, w.readSecrets), /attached again/);
  assert.equal(w.read, 0); void q; void x25519PrivateKey;
});
