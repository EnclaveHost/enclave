// linux/host/lab-relay.mjs PORT ROOTS.pem IMAGE[:KERNEL]... - LAB: the relay's own tunnel hub (relay/tunnel.js) alone on
// a port, admitting only the Linux host attach with these TPM roots and host images. For rehearsing a host image's
// agent against the real admission code without touching a relay anyone uses. Prints what the hub decides and, when
// a host is attached, its public row and its answers to /availability and /v1/health.
import http from "node:http";
import fs from "node:fs";
import { createTunnelHub } from "../../relay/tunnel.js";
const [port, roots, ...images] = process.argv.slice(2);
const hub = createTunnelHub({ attest: { linuxHost: { ekRoots: fs.readFileSync(roots, "utf8"), images } },
  onChange: async () => { for (const r of hub.origins()) { console.log("ROW " + JSON.stringify(r));
    for (const p of ["/availability", "/v1/health"]) { try { console.log(`ANSWER ${p} ` + JSON.stringify(await hub.fetchJson(r.endpoint, p))); } catch (e) { console.log(`ANSWER ${p} failed: ${e.message}`); } } } } });
const server = http.createServer((q, r) => { r.statusCode = 404; r.end(); });
server.on("upgrade", (q, s, h) => hub.handleUpgrade(q, s, h));
server.listen(Number(port), "127.0.0.1", () => console.log(`lab relay hub on 127.0.0.1:${port}, ${images.length} image(s) listed`));
