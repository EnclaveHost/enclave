// linux/host/lab-agent.mjs - the host image's side of the "linux-tpm-host/v1" attach exchange, for the lab: it answers
// the two rounds over HTTP so linux/host/lab-attach.mjs can play the relay from outside a machine nobody can log in to.
// The shipped agent will make the same two calls over the relay's tunnel instead. LAB CODE: it offers nothing but the
// exchange, and the exchange gives away only what any relay is sent.
//   POST /keys                                     -> { ek, aikPub, aikName }
//   POST /attest { nonce, credentialBlob, secret } -> the attest frame (all three base64)
// The transport key is made at start and lives in this process only: a new boot is a new key.
import http from "node:http";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { linuxHostKeys, buildLinuxHostFrame, parseToolOutput } from "./linuxhost-evidence.mjs";

const TOOL = new URL("./tpm-evidence.sh", import.meta.url).pathname;
const PORT = Number(process.env.ENCLAVE_LAB_AGENT_PORT || 7411);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const spki = publicKey.export({ type: "spki", format: "der" });
let busy = Promise.resolve();
// one TPM command at a time
const tpm = (cmd) => (busy = busy.catch(() => {}).then(() => new Promise((res, rej) => {
  if (!/^[a-z]+( [0-9a-f]+)*$/.test(cmd)) return rej(new Error("bad TPM command"));
  execFile("/bin/sh", [TOOL, ...cmd.split(" ")], { maxBuffer: 1 << 20, timeout: 60000 }, (e, out, err) => (e ? rej(new Error(`tpm ${cmd.split(" ")[0]}: ${String(err || e.message).trim().slice(0, 300)}`)) : res(parseToolOutput(out))));
})));
const body = (req) => new Promise((res, rej) => { const parts = []; let n = 0; req.on("data", (d) => { n += d.length; if (n > 64 * 1024) { rej(new Error("body too large")); req.destroy(); } else parts.push(d); }); req.on("end", () => res(Buffer.concat(parts))); req.on("error", rej); });
const b64 = (v, cap) => { if (typeof v !== "string" || v.length > 4 * Math.ceil(cap / 3) + 4) throw new Error("bad field"); const b = Buffer.from(v, "base64"); if (!b.length || b.length > cap) throw new Error("bad field"); return b; };

http.createServer(async (req, res) => {
  const send = (code, obj) => { const s = JSON.stringify(obj); res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(s) }); res.end(s); };
  try {
    if (req.method !== "POST") return send(405, { error: "POST only" });
    if (req.url === "/keys") return send(200, await linuxHostKeys(tpm));
    if (req.url === "/attest") {
      const f = JSON.parse((await body(req)).toString("utf8"));
      return send(200, await buildLinuxHostFrame({ nonce: b64(f.nonce, 32), credentialBlob: b64(f.credentialBlob, 1024), secret: b64(f.secret, 1024), spki, privateKey, tpm,
                                                    statement: { stated: true, image: "enclave-host", lab: true } }));
    }
    send(404, { error: "no such route" });
  } catch (e) { send(500, { error: String(e.message || e).slice(0, 400) }); }
}).listen(PORT, "0.0.0.0", () => console.log(`[lab-agent] attach exchange on :${PORT}`));
