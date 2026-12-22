// linux/host/tpm-evidence.sh activate: the policy session it starts is a saved context the TPM keeps after the script
// ends, so it must be flushed on every way out. On 2026-12-22 the NucBox's TPM was in dictionary-attack lockout, each
// attach try failed at policysecret, set -e skipped the flush, and the retries filled the TPM's session slots
// (0x905, out of session handles): no attach could start after the lockout healed. These runs use stand-in tpm2_*
// commands on PATH that record what they were asked and fail where told; no TPM is touched.
//   run: node --test test/tpm-evidence-session.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "linux", "host", "tpm-evidence.sh");

// each stand-in logs "name args" and makes the files its real namesake would
const STUB = `#!/bin/sh
n=\${0##*/}; echo "$n $*" >> "$TPM_STUB_LOG"
case " $TPM_STUB_FAIL " in *" $n "*) echo "$n: TPM_RC_LOCKOUT" >&2; exit 1;; esac
[ "$n" = tpm2_flushcontext ] && exit 0
while [ $# -gt 0 ]; do case "$1" in -S|-c|-u|-o|-n) printf x > "$2"; shift;; esac; shift; done
exit 0
`;

function world(fail = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tpm-evidence-"));
  const bin = path.join(dir, "bin"), state = path.join(dir, "state"), log = path.join(dir, "log");
  fs.mkdirSync(bin); fs.mkdirSync(state);
  for (const n of ["tpm2_createek", "tpm2_createak", "tpm2_nvread", "tpm2_getekcertificate", "tpm2_startauthsession",
                   "tpm2_policysecret", "tpm2_activatecredential", "tpm2_flushcontext"])
    fs.writeFileSync(path.join(bin, n), STUB, { mode: 0o755 });
  fs.writeFileSync(log, "");
  const run = () => spawnSync("sh", [SCRIPT, "activate", "00ab", "cd01"], { encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, ENCLAVE_TPM_DIR: state, TPM_STUB_LOG: log, TPM_STUB_FAIL: fail } });
  const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  return { dir, state, run, calls, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const started = (calls) => calls.filter((c) => c.startsWith("tpm2_startauthsession")).length;
const flushed = (calls) => calls.filter((c) => c === "tpm2_flushcontext s.ctx").length;

test("a successful activate flushes its session once and prints the credential", () => {
  const w = world();
  try {
    const r = w.run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^credential [0-9a-f]+$/m);
    assert.equal(started(w.calls()), 1);
    assert.ok(flushed(w.calls()) >= 1);
    assert.ok(!fs.existsSync(path.join(w.state, "s.ctx")), "no session context left behind");
  } finally { w.done(); }
});

for (const step of ["tpm2_policysecret", "tpm2_activatecredential"]) {
  test(`a failed ${step} (a locked-out TPM) still flushes the session it started`, () => {
    const w = world(step);
    try {
      const r = w.run();
      assert.notEqual(r.status, 0, "the failure is still reported");
      assert.doesNotMatch(r.stdout, /credential/);
      assert.equal(started(w.calls()), 1);
      assert.equal(flushed(w.calls()), 1, `the session is flushed after ${step} fails:\n${w.calls().join("\n")}`);
      assert.ok(!fs.existsSync(path.join(w.state, "s.ctx")));
      assert.ok(!fs.existsSync(path.join(w.state, "cred.in")));
    } finally { w.done(); }
  });
}

test("thirty failed tries leave no session behind: each one flushes the session it started", () => {
  const w = world("tpm2_policysecret");
  try {
    for (let i = 0; i < 30; i++) assert.notEqual(w.run().status, 0);
    assert.equal(started(w.calls()), 30);
    assert.equal(flushed(w.calls()), 30);
  } finally { w.done(); }
});

test("a session context an earlier run left in the directory is flushed before a new session starts", () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.state, "s.ctx"), "left by a killed run");
    assert.equal(w.run().status, 0);
    const c = w.calls(), firstFlush = c.indexOf("tpm2_flushcontext s.ctx"), start = c.findIndex((x) => x.startsWith("tpm2_startauthsession"));
    assert.ok(firstFlush >= 0 && firstFlush < start, `stale session flushed first:\n${c.join("\n")}`);
  } finally { w.done(); }
});
