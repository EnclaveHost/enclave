// /usr/lib/enclave/lab-front-probe.mjs PORT NONCE_HEX OUT.json - LAB: what a host's agent does to a whole-VM guest it
// started: connect to the guest's front over TLS, note the key the connection really presented, and ask for a fresh
// attestation document over a nonce. Writes { spki, nonce, document } for a verifier elsewhere; judges nothing here.
import tls from "node:tls";
import fs from "node:fs";
const [port, nonce, out] = process.argv.slice(2);
if (!/^[0-9a-f]{64}$/.test(nonce || "")) { console.log("nonce is 64 hex digits"); process.exit(2); }
const sock = tls.connect({ host: "127.0.0.1", port: Number(port), rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] }, () => {
  const cert = sock.getPeerX509Certificate();
  const spki = cert.publicKey.export({ type: "spki", format: "der" });
  sock.write(`GET /.well-known/enclave-attestation?nonce=${nonce} HTTP/1.1\r\nHost: lab\r\nConnection: close\r\n\r\n`);
  let buf = Buffer.alloc(0);
  sock.on("data", (d) => { buf = Buffer.concat([buf, d]); });
  sock.on("end", () => {
    const text = buf.toString("utf8"), i = text.indexOf("\r\n\r\n"), status = text.slice(0, text.indexOf("\r\n"));
    let body = text.slice(i + 4); const j = body.indexOf("{"), k = body.lastIndexOf("}");
    let document = null; try { document = JSON.parse(body.slice(j, k + 1)); } catch {}
    fs.writeFileSync(out, JSON.stringify({ status, spki: spki.toString("base64"), nonce, document }));
    console.log(document ? `front answered: ${document.format || "?"}, platform ${document.platform || "?"}` : `front answered without a document: ${status}`);
    process.exit(document ? 0 : 1);
  });
});
sock.on("error", (e) => { console.log(`no front: ${e.message}`); process.exit(1); });
setTimeout(() => { console.log("no front: timed out"); process.exit(1); }, 20000).unref();
