// A Linux host's certificate step and agent configuration (network/linuxhost-app-serve.mjs): the guest's key is the
// only one that gets a certificate, over a connection pinned to it, and the agent is told only what a version says.
import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { certifyLinuxHostApp, linuxHostAgentConfig, appNameFor, pinnedRequest } from "../network/linuxhost-app-serve.mjs";
import { haveOpenssl, tmpdir } from "./fixtures/vbs-synthetic.mjs";

const DEP = "0x" + "7a".repeat(32), NAME = appNameFor(DEP);
function guest() {
  const d = tmpdir("lh-serve-"), key = path.join(d, "k.pem"), crt = path.join(d, "c.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", crt, "-subj", `/CN=${NAME}`, "-days", "30"], { stdio: "ignore" });
  const certPem = fs.readFileSync(crt, "utf8"), spki = createHash("sha256").update(new X509Certificate(certPem).publicKey.export({ type: "spki", format: "der" })).digest("hex");
  const seen = [];
  const server = https.createServer({ key: fs.readFileSync(key), cert: certPem }, (q, r) => { let b = ""; q.on("data", (x) => { b += x; }); q.on("end", () => { seen.push([q.method, q.url, b]);
    if (q.url === "/.well-known/enclave-csr") return r.end("CSR-PEM");
    if (q.url === "/.well-known/enclave-cert") { r.setHeader("content-type", "application/json"); return r.end(JSON.stringify({ installed: b === certPem })); }
    r.statusCode = 404; r.end(); }); });
  return new Promise((res) => server.listen(0, "127.0.0.1", () => res({ server, port: server.address().port, spki, certPem, seen })));
}

test("the guest's own key gets the certificate, asked for by the operator, over a connection pinned to that key", { skip: !haveOpenssl }, async (t) => {
  const g = await guest(); t.after(() => g.server.close());
  const calls = [], base = { port: g.port, spkiSha256: g.spki, name: NAME, endpoint: "https://relay.test/t/h", relay: "https://relay.test", now: () => 1_700_000_000_000,
    sign: async (m) => { calls.push(m); return "0xsig"; }, csr: { parse: (pem, name) => ({ spkiHash: g.spki, pem, name }), message: (...a) => a.join("|") } };
  const relay = (status, body) => async (url, o) => { calls.push([url, JSON.parse(o.body)]); return new Response(JSON.stringify(body), { status }); };
  const r = await certifyLinuxHostApp({ ...base, fetch: relay(200, { certPem: g.certPem }) });
  assert.equal(r.installed, true); assert.ok(r.renewAt < r.notAfter);
  assert.equal(calls[0], `${NAME}|https://relay.test/t/h|${g.spki}|1700000000`);
  assert.deepEqual(calls[1], ["https://relay.test/v1/certs/issue", { name: NAME, csr: "CSR-PEM", endpoint: "https://relay.test/t/h", ts: 1700000000, opSig: "0xsig" }]);
  assert.deepEqual(g.seen.map((s) => s.slice(0, 2)), [["GET", "/.well-known/enclave-csr"], ["POST", "/.well-known/enclave-cert"]]);
  assert.deepEqual(await certifyLinuxHostApp({ ...base, fetch: relay(202, { retryAfterSec: 30 }) }), { ordered: true, retryMs: 30000 });
  await assert.rejects(certifyLinuxHostApp({ ...base, fetch: relay(403, { code: "host_ineligible" }) }), /answered 403 \(host_ineligible\)/);
  // another key on the port, a request for another key, a certificate for another key: each refused
  await assert.rejects(certifyLinuxHostApp({ ...base, spkiSha256: "00".repeat(32), fetch: relay(200, {}) }), /another key than its report named/);
  await assert.rejects(certifyLinuxHostApp({ ...base, csr: { ...base.csr, parse: () => ({ spkiHash: "11".repeat(32) }) }, fetch: relay(200, {}) }), /not for its attested key/);
  const other = await guest(); t.after(() => other.server.close());
  await assert.rejects(certifyLinuxHostApp({ ...base, fetch: relay(200, { certPem: other.certPem }) }), /issued certificate is not for the guest's key/);
  assert.deepEqual(await certifyLinuxHostApp({ ...base, request: async () => ({ status: 404, text: "" }), fetch: relay(200, {}) }), { none: true });
  await assert.rejects(pinnedRequest({ port: g.port, spkiSha256: other.spki, servername: NAME, pathName: "/" }), /another key/);
});

test("the agent's configuration names this host type, each app's own name and port, and no key", () => {
  const expected = { appSha256: "ab".repeat(32), runtimeId: "cd".repeat(32), measurements: [], linuxHost: [{ launchDigest: "12".repeat(32), guestSvn: 1 }] };
  const base = { stateDir: "/run/enclave/network", operatorKeyFile: "/run/enclave/boot/operator.key", runner: "0x" + "11".repeat(32), endpoint: "https://relay.test/t/h", relayBase: "https://relay.test",
    addressBook: "0x" + "22".repeat(20), rpc: ["https://rpc.test"], checkers: ["0x" + "33".repeat(20)], dns: [{ address: "resolver.test:443", serverName: "resolver.test", path: "/dns-query" }], policyFile: "/run/enclave/network/policy.json", tpmDir: "/run/enclave/network-tpm" };
  const { config, expectedFiles } = linuxHostAgentConfig({ ...base, apps: [{ deploymentId: DEP, appRef: "catalog://x/0", configCid: "{}", expected, port: 18443 }] });
  assert.deepEqual(config.linuxHost, { policyFile: base.policyFile, tpmTool: "/usr/lib/enclave/tpm-evidence.sh", tpmDir: base.tpmDir });
  assert.deepEqual(config.apps, [{ deploymentId: DEP, names: [NAME], expectedFile: `/run/enclave/network/expected/${DEP}.json`, internetMode: "enclave-network" }]);
  assert.deepEqual(expectedFiles, [[`/run/enclave/network/expected/${DEP}.json`, { appRef: "catalog://x/0", configCid: "{}", ...expected, snpVm: { port: 18443 } }]]);
  assert.equal(JSON.stringify(config).includes("upstream"), false); assert.equal(config.linux, undefined); assert.equal(config.shield, undefined);
  assert.throws(() => linuxHostAgentConfig({ ...base, checkers: [] }), /checker addresses/);
});
