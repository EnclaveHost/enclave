// /usr/lib/enclave/agent.mjs - the host's connection to a relay (LAB until a relay admits this host type). It opens
// the relay's tunnel, proves this boot through the TPM ("linux-tpm-host/v1": the keys round, then the quote over
// the firmware log bound to the relay's nonce and to this process's transport key), and then answers the relay's
// requests. What a relay learns is what the attach proves: which host image firmware started, with Secure Boot on,
// and the boot's host key. It is a host; nothing here claims the host cannot read its guests.
//
// The relay and the name are the owner's choice and are not measured (EFI/enclave/host.conf on the boot
// partition: relay=wss://HOST[:PORT]/PATH and name=NAME; ws:// is taken too, for a relay on the owner's own network). Neither can make the attach say anything the TPM did not
// sign; a relay that is not the one a tenant uses simply lists a host that tenant never sees. With no file the relay
// is the public one and the name is derived from the TPM's endorsement certificate, so it is the same every boot.
// The transport key is made here at every start and never leaves this process.
import { generateKeyPairSync, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import tls from "node:tls";
import WebSocket from "ws";
import { linuxHostKeys, buildLinuxHostFrame, parseToolOutput } from "./linuxhost-evidence.mjs";
import { availabilityFromText } from "./host-capacity.mjs";

const TOOL = "/usr/lib/enclave/tpm-evidence.sh", RUN = "/run/enclave";
const log = (m) => console.log(`[enclave agent] ${m}`);
const sha256 = (b) => createHash("sha256").update(b).digest();
const conf = (() => { try { return fs.readFileSync(`${RUN}/host.conf`, "utf8"); } catch { return ""; } })();
const pick = (re, dflt) => { const m = re.exec(conf); return m ? m[1] : dflt; };
const RELAY = pick(/^relay=(wss?:\/\/[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?\/[A-Za-z0-9._\/-]{0,200})$/m, "wss://api.enclave.host/v1/fleet-tunnel");

// one TPM command at a time, in a state directory of this process's own (the lab agent keeps another)
let busy = Promise.resolve();
const tpm = (cmd) => (busy = busy.catch(() => {}).then(() => new Promise((res, rej) => {
  if (!/^[a-z]+( [0-9a-f]+)*$/.test(cmd)) return rej(new Error("bad TPM command"));
  execFile("/bin/sh", [TOOL, ...cmd.split(" ")], { maxBuffer: 16 << 20, timeout: 60000, env: { ...process.env, ENCLAVE_TPM_DIR: `${RUN}/agent-tpm` } },
    (e, out, err) => (e ? rej(new Error(`tpm ${cmd.split(" ")[0]}: ${String(err || e.message).trim().slice(0, 300)}`)) : res(parseToolOutput(out))));
})));
const readLog = (p) => { if (!/^\/sys\/kernel\/security\/[a-z0-9/_]+$/.test(p)) throw new Error("unexpected log path"); return fs.readFileSync(p); };

const transport = generateKeyPairSync("ed25519");
const spki = transport.publicKey.export({ type: "spki", format: "der" }), keyFp = sha256(spki).toString("hex");
// the lease service signs its sponsored-registration requests with this boot's transport key, the one the relay
// verified at attach: root's alone, in memory-backed /run, gone with the boot
try { fs.writeFileSync(`${RUN}/transport.key`, transport.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 }); } catch {}
let keys = null, name = null, state = { attached: false, since: null, relay: RELAY, last: "starting" };

const OPERATOR_KEY = `${RUN}/boot/operator.key`, SIGNER = "/usr/lib/enclave/operator-sign.mjs";
const operatorSig = (message) => new Promise((res) => {
  if (!fs.existsSync(OPERATOR_KEY) || !fs.existsSync(SIGNER)) return res(null);
  const c = execFile(process.execPath, [SIGNER, OPERATOR_KEY], { timeout: 20000 }, (e, out, err) => {
    if (e) { log(`no operator signature: ${String(err || e.message).trim().slice(0, 200)}`); return res(null); }
    try { const r = JSON.parse(out); state.operator = r.address; res(r.signature); } catch { res(null); }
  });
  c.stdin.end(message);
});

async function prepare() {
  // the endorsement certificate the owner's boot partition may carry (fetched once from the TPM maker's service), so a
  // host with a slow or absent path to that service still has it; the TPM proves it is its own
  try { fs.mkdirSync(`${RUN}/agent-tpm`, { recursive: true, mode: 0o700 }); if (fs.existsSync(`${RUN}/boot/ek.crt`) && !fs.existsSync(`${RUN}/agent-tpm/ek.crt`)) fs.copyFileSync(`${RUN}/boot/ek.crt`, `${RUN}/agent-tpm/ek.crt`); } catch {}
  keys = await linuxHostKeys(tpm);   // also warms the TPM keys, so the relay's 15 seconds are for the quote
  const fromTpm = "lh-" + sha256(Buffer.from(keys.ek, "base64")).toString("hex").slice(0, 12);
  name = pick(/^name=([A-Za-z0-9_-]{1,64})$/m, fromTpm);
  try { fs.writeFileSync(`${RUN}/host-name`, name + "\n"); } catch {}   // for the lease service: the registry id is the endpoint's
}

function serve(f) {   // the relay's requests through the tunnel: this host says only what it is
  const hostKey = (() => { try { return fs.readFileSync(`${RUN}/host-key.pub`).toString("hex"); } catch { return null; } })();
  // what the lease service offers and runs (host-capacity.mjs); before it has started, or on a host that takes no leases, nothing
  const capacity = (() => { try { return availabilityFromText(fs.readFileSync(`${RUN}/capacity.json`, "utf8")); } catch { return {}; } })();
  // claimEnabled: this host takes other owners' deployments only when its operator opened it (apps.conf scope=market) and a
  // slot is free; a relay lists it for sale only then, and only a relay that has the Linux host tenant lane on
  const open = capacity.scope === "market" && capacity.vcpusFree > 0;
  const body = f.path.startsWith("/availability") ? { guests: 0, ...capacity, claimEnabled: open, fullService: false, tier: "linux-host", hostExcluded: false }
    : f.path.startsWith("/v1/health") ? { ok: true, technology: "linux-tpm-host", tier: "linux-host", hostExcluded: false, hostKey, transportKeyFp: keyFp, since: state.since }
    : null;
  return { t: "res", id: f.id, status: body ? 200 : 404, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body || { error: "not found" })).toString("base64") };
}

// A relay's question about ONE app this host runs (relay/linuxhost-market.mjs): connect to that guest's front on the
// loopback port the lease service gave it, note the key the connection really presented, ask the guest for a fresh
// document over the relay's nonce, and hand both back. Nothing is judged here and nothing here is believed: the relay
// checks the guest's report under the host key of the attach it authenticated, bound to that key and that nonce.
const answer = (f, status, body) => ({ t: "res", id: f.id, status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)).toString("base64") });
let probes = 0;
async function appEvidence(f) {
  const q = new URLSearchParams(String(f.path).split("?")[1] || ""), id = String(q.get("deployment") || ""), nonce = String(q.get("nonce") || "");
  if ((f.method && f.method !== "GET") || !/^0x[0-9a-f]{64}$/.test(id) || !/^[0-9a-f]{64}$/.test(nonce)) return answer(f, 400, { error: "deployment and nonce required" });
  let port = 0; try { port = Number(JSON.parse(fs.readFileSync(`${RUN}/leases/${id}.route.json`, "utf8")).port); } catch {}
  if (!(Number.isInteger(port) && port >= 1024 && port <= 65535)) return answer(f, 404, { error: "this host runs no such deployment" });
  if (probes >= 4) return answer(f, 503, { error: "busy" });
  probes++;
  try {
    const got = await new Promise((res, rej) => {
      const sock = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] }, () => {
        let spki; try { spki = sock.getPeerX509Certificate().publicKey.export({ type: "spki", format: "der" }); } catch (e) { sock.destroy(); return rej(new Error("the guest presented no key")); }
        sock.write(`GET /.well-known/enclave-attestation?nonce=${nonce} HTTP/1.1\r\nHost: guest\r\nConnection: close\r\n\r\n`);
        let buf = Buffer.alloc(0);
        sock.on("data", (d) => { buf = Buffer.concat([buf, d]); if (buf.length > 65536) sock.destroy(new Error("the guest's answer is too long")); });
        sock.on("end", () => { const text = buf.toString("utf8"), body = text.slice(text.indexOf("\r\n\r\n") + 4), j = body.indexOf("{"), k = body.lastIndexOf("}");
          try { res({ spki: spki.toString("base64"), document: JSON.parse(body.slice(j, k + 1)) }); } catch { rej(new Error("the guest gave no document")); } });
      });
      sock.setTimeout(15000, () => sock.destroy(new Error("the guest did not answer in time")));
      sock.on("error", (e) => rej(e));
    });
    return answer(f, 200, got);
  } catch (e) { return answer(f, 502, { error: String(e.message).slice(0, 160) }); }
  finally { probes--; }
}

let backoff = 2000;
function connect() {
  const ws = new WebSocket(RELAY, { headers: { "x-metal-name": name, "x-metal-attest": "1" }, handshakeTimeout: 20000, maxPayload: 16 << 20 });
  let pending = null, lastSeen = Date.now();
  const watchdog = setInterval(() => { if (Date.now() - lastSeen > 100000) { log("the relay has been silent: reconnecting"); ws.terminate(); } }, 15000);
  ws.on("message", async (data) => {
    lastSeen = Date.now();
    let f; try { f = JSON.parse(data); } catch { return; }
    try {
      if (f.t === "challenge") {
        pending = { nonce: Buffer.from(f.nonce, "base64") };
        ws.send(JSON.stringify({ t: "vbs-keys", ek: keys.ek, ekChain: [], aikPub: keys.aikPub, aikName: keys.aikName }));
      } else if (f.t === "vbs-credential" && pending) {
        const frame = await buildLinuxHostFrame({ nonce: pending.nonce, credentialBlob: Buffer.from(f.credentialBlob, "base64"), secret: Buffer.from(f.secret, "base64"),
          spki, privateKey: transport.privateKey, tpm, readLog, statement: { agent: "enclave-linux-host/1", name } });
        // the operator's consent to this name on this boot's transport key and this TPM, when the owner left an operator
        // key on the boot partition: a name registered on chain is given to nobody else, and the relay serves an
        // operator's own apps only on this signature (relay/host-delegation.mjs attachMessageV2)
        const sig = await operatorSig(`enclave-tunnel-attach/2:${name}:${pending.nonce.toString("base64")}:${keyFp}:${sha256(Buffer.from(keys.ek, "base64")).toString("hex")}`);
        if (sig) frame.operatorSig = sig;
        // the owners who delegated their hosting to this host (each a message its owner signed; the relay verifies every
        // one against the operator it verified, and ignores the rest)
        try { const d = JSON.parse(fs.readFileSync(`${RUN}/boot/delegations.json`, "utf8")); if (sig && Array.isArray(d)) frame.rad.delegations = d.filter((x) => x && typeof x.message === "string" && typeof x.signature === "string").slice(0, 8); } catch {}
        ws.send(JSON.stringify(frame));
      } else if (f.t === "attest-result") {
        if (f.ok) { state = { ...state, attached: true, since: new Date().toISOString(), last: `attached as ${name} (${f.tier || "?"})` }; backoff = 2000;
          log(`${state.last} to ${new URL(RELAY).host}`);
          ws.send(JSON.stringify({ t: "hello", name, mode: "linux-host", transportKeyFp: keyFp })); }
        else { state = { ...state, attached: false, last: `the relay refused the attach: ${String(f.reason).slice(0, 400)}` }; log(state.last); }
      } else if (f.t === "ping") ws.send(JSON.stringify({ t: "pong" }));
      else if (f.t === "req") ws.send(JSON.stringify(String(f.path || "").startsWith("/v1/linuxhost/app-evidence") ? await appEvidence(f) : serve(f)));
    } catch (e) { log(`attach step failed: ${String(e.message).slice(0, 300)}`); try { ws.close(); } catch {} }
  });
  const again = (why) => { clearInterval(watchdog); if (state.attached) log(`tunnel closed (${why})`); state = { ...state, attached: false };
    try { fs.writeFileSync(`${RUN}/agent-state.json`, JSON.stringify(state)); } catch {}
    setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 60000); };
  let done = false;
  ws.on("close", (c) => { if (!done) { done = true; again(`code ${c}`); } });
  ws.on("error", (e) => { if (!done) { done = true; state.last = `cannot reach the relay: ${e.message}`; again(e.message); try { ws.terminate(); } catch {} } });
  ws.on("open", () => { lastSeen = Date.now(); });
}
// The machine's owner can read what this host's services said: the end of their journal, on the loopback only. The
// owner's own system, running as a guest through the host's network, reaches the host's loopback; nothing outside can.
// Nothing secret is logged by these services, and nothing here is trusted by anyone.
http.createServer((req, res) => {
  if (req.method !== "GET" || req.url !== "/log") { res.statusCode = 404; return res.end(); }
  execFile("journalctl", ["-b", "--no-pager", "-o", "short-iso", "-n", "600", "-u", "enclave-leased", "-u", "enclave-agent", "-u", "enclave-hostd", "-u", "enclave-wifi", "-u", "enclave-network-agent", "-u", "enclave-owner-guest"],
    { maxBuffer: 4 << 20, timeout: 20000 }, (e, out) => { res.setHeader("content-type", "text/plain; charset=utf-8"); res.end(e ? `journal unavailable: ${e.message}\n` : out); });
}).listen(7412, "127.0.0.1").on("error", (e) => log(`no log port: ${e.message}`));
setInterval(() => { try { fs.writeFileSync(`${RUN}/agent-state.json`, JSON.stringify(state)); } catch {} }, 10000).unref();

for (;;) { try { await prepare(); break; } catch (e) { log(`not ready: ${String(e.message).slice(0, 200)}`); await new Promise((r) => setTimeout(r, 10000)); } }
log(`this host is ${name}; relay ${new URL(RELAY).host}`);
connect();
