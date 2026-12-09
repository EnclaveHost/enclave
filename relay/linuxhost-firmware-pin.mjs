// The firmware pin of a Linux Shield host (docs/design/linux-shield-host.md). A Linux host has no memory encryption, so
// code that runs before its measured host image (the platform firmware, PCR 0, and the option ROMs of its add-in cards,
// PCR 2) could read every guest. Neither is on any list: one machine's firmware is not another's. So the relay pins them
// per host, trust on first use: at a host's first admitted attach it records the values its TPM quoted, and every later
// attach must quote the same ones. A reflashed BIOS or card ROM then refuses that host's attach until this relay's
// operator removes its entry from the pin file, which is the re-approval.
//
// A host is the TPM it attests with (the EK certificate), not its name: a name moves, a TPM does not.
//   pcr0   recorded at the first attach, then must never change
//   pcr2   recorded at the first attach that quotes it (an image that quotes the option ROMs); once recorded, every later
//          attach must quote it with the same value, so a host cannot go back to an image that does not
import fs from "node:fs";
import path from "node:path";

const HEX64 = /^[0-9a-f]{64}$/;

export function createFirmwarePins({ file, now = () => new Date(), log = () => {} } = {}) {
  if (!file || typeof file !== "string") throw new Error("the firmware pin needs a file");
  let pins = {};
  try { pins = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") throw new Error(`the firmware pin file ${file} is unreadable: ${e.message}`); }
  if (!pins || typeof pins !== "object" || Array.isArray(pins)) throw new Error(`the firmware pin file ${file} is not an object`);
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pins, null, 1) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const reapprove = `this relay's operator re-approves it by removing its entry from ${file}`;

  /** boot: the verifier's verdict.boot; name: the name it attaches under. -> { ok, pinned } or { ok: false, reason } */
  function judge(boot, name) {
    const ek = String(boot && boot.ekCertSha256 || "").toLowerCase(), pcr0 = String(boot && boot.pcr0 || "").toLowerCase();
    const pcr2 = boot && boot.pcr2 ? String(boot.pcr2).toLowerCase() : null;
    if (!HEX64.test(ek)) return { ok: false, reason: "the attach names no TPM (EK certificate) to pin its firmware to" };
    if (!HEX64.test(pcr0)) return { ok: false, reason: "the attach quotes no platform firmware measurement (PCR 0)" };
    if (pcr2 !== null && !HEX64.test(pcr2)) return { ok: false, reason: "the attach states an unusable option ROM measurement (PCR 2)" };
    const at = now().toISOString(), p = pins[ek];
    if (!p) {
      pins[ek] = { name: String(name || ""), pcr0, pcr2, pinnedAt: at, ...(pcr2 ? { pcr2PinnedAt: at } : {}) };
      save(); log(`[linuxhost-firmware] ${name}: firmware pinned at its first attach (PCR 0 ${pcr0.slice(0, 16)}…${pcr2 ? `, PCR 2 ${pcr2.slice(0, 16)}…` : ", option ROMs not quoted by this image"})`);
      return { ok: true, pinned: view(pins[ek]) };
    }
    if (p.pcr0 !== pcr0) return { ok: false, reason: `the platform firmware (PCR 0) changed since this host's firmware was pinned at ${p.pinnedAt}; ${reapprove}` };
    if (p.pcr2) {
      if (pcr2 === null) return { ok: false, reason: `this image does not quote the option ROMs (PCR 2), which this host's earlier attach pinned at ${p.pcr2PinnedAt}; ${reapprove}` };
      if (p.pcr2 !== pcr2) return { ok: false, reason: `the option ROMs (PCR 2) changed since they were pinned at ${p.pcr2PinnedAt}; ${reapprove}` };
    } else if (pcr2) {
      p.pcr2 = pcr2; p.pcr2PinnedAt = at; save();
      log(`[linuxhost-firmware] ${name}: option ROMs pinned at the first attach that quotes them (PCR 2 ${pcr2.slice(0, 16)}…)`);
    }
    return { ok: true, pinned: view(p) };
  }
  const view = (p) => ({ pcr0: p.pcr0, pcr2: p.pcr2 || null, optionRoms: !!p.pcr2, pinnedAt: p.pinnedAt, ...(p.pcr2PinnedAt ? { pcr2PinnedAt: p.pcr2PinnedAt } : {}) });
  return { judge, file };
}

// What an attach still omits once its firmware is pinned: the verifier's omissions less the ones the pin covers.
export function omissionsAfterPin(omissions, pinned) {
  return (omissions || []).filter((o) => !(pinned && o === "platform-firmware-unpinned") && !(pinned && pinned.optionRoms && o === "option-roms-unpinned"));
}
