// The per-host firmware pin of a Linux Shield host (relay/linuxhost-firmware-pin.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFirmwarePins, omissionsAfterPin } from "../relay/linuxhost-firmware-pin.mjs";

const hex = (c) => c.repeat(64);
const EK = hex("e"), OTHER_EK = hex("f"), PCR0 = hex("0"), PCR0B = hex("1"), PCR2 = hex("2"), PCR2B = hex("3");
const boot = (o = {}) => ({ ekCertSha256: EK, pcr0: PCR0, pcr2: null, ...o });
const fresh = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fwpin-")), "pins.json");

test("the first attach pins the firmware; the same firmware attaches again", () => {
  const file = fresh(), pins = createFirmwarePins({ file });
  const a = pins.judge(boot(), "nucbox");
  assert.equal(a.ok, true); assert.equal(a.pinned.pcr0, PCR0); assert.equal(a.pinned.optionRoms, false);
  assert.equal(pins.judge(boot(), "nucbox").ok, true);
  // persisted, private, and read back by a restarted relay
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(createFirmwarePins({ file }).judge(boot(), "nucbox").ok, true);
});

test("changed platform firmware refuses, and says how to re-approve", () => {
  const file = fresh(), pins = createFirmwarePins({ file });
  pins.judge(boot(), "nucbox");
  const r = pins.judge(boot({ pcr0: PCR0B }), "nucbox");
  assert.equal(r.ok, false); assert.match(r.reason, /PCR 0\) changed/); assert.match(r.reason, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // under another name it is still the same TPM
  assert.equal(pins.judge(boot({ pcr0: PCR0B }), "renamed").ok, false);
  // re-approval: the operator removes the entry, and the next attach pins anew
  fs.writeFileSync(file, "{}\n");
  assert.equal(createFirmwarePins({ file }).judge(boot({ pcr0: PCR0B }), "nucbox").ok, true);
});

test("option ROMs: pinned at the first attach that quotes them; changed, or no longer quoted, refuses", () => {
  const file = fresh(), pins = createFirmwarePins({ file });
  assert.equal(pins.judge(boot(), "nucbox").pinned.optionRoms, false);          // an older image: not quoted yet
  const up = pins.judge(boot({ pcr2: PCR2 }), "nucbox");                          // the new image quotes them
  assert.equal(up.ok, true); assert.equal(up.pinned.optionRoms, true); assert.equal(up.pinned.pcr2, PCR2);
  assert.equal(pins.judge(boot({ pcr2: PCR2 }), "nucbox").ok, true);
  const changed = pins.judge(boot({ pcr2: PCR2B }), "nucbox");
  assert.equal(changed.ok, false); assert.match(changed.reason, /option ROMs \(PCR 2\) changed/);
  const back = pins.judge(boot(), "nucbox");
  assert.equal(back.ok, false); assert.match(back.reason, /does not quote the option ROMs/);
});

test("hosts are pinned apart; an attach without a TPM or firmware value pins nothing", () => {
  const file = fresh(), pins = createFirmwarePins({ file });
  assert.equal(pins.judge(boot(), "a").ok, true);
  assert.equal(pins.judge(boot({ ekCertSha256: OTHER_EK, pcr0: PCR0B }), "b").ok, true);
  assert.equal(pins.judge(boot({ ekCertSha256: null }), "c").ok, false);
  assert.equal(pins.judge(boot({ ekCertSha256: hex("a"), pcr0: null }), "d").ok, false);
  assert.equal(pins.judge(boot({ ekCertSha256: hex("b"), pcr2: "zz" }), "e").ok, false);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).sort(), [EK, OTHER_EK].sort());
});

test("an unreadable pin file stops the relay from starting the pin, rather than pinning anew", () => {
  const file = fresh(); fs.writeFileSync(file, "not json");
  assert.throws(() => createFirmwarePins({ file }), /unreadable/);
});

test("omissions the pin covers are no longer stated", () => {
  const all = ["platform-firmware-unpinned", "option-roms-unpinned"];
  assert.deepEqual(omissionsAfterPin(all, null), all);
  assert.deepEqual(omissionsAfterPin(all, { optionRoms: false }), ["option-roms-unpinned"]);
  assert.deepEqual(omissionsAfterPin(all, { optionRoms: true }), []);
});
