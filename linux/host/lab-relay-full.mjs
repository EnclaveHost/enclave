// linux/host/lab-relay-full.mjs - LAB: the relay's hub (relay/tunnel.js) and its host sponsorship (relay/host-sponsor.mjs)
// on one local port, for rehearsing a Linux host image end to end against a private copy of the chain: attach, the
// operator rule, sponsored registration, delegations. No relay anyone uses is touched; the keys are throwaway keys
// that mean something only on that chain copy. Settings (environment):
//   LAB_PORT  LAB_ORIGIN (the public origin the host names, e.g. https://HOST)  LAB_RPC (the chain copy)
//   LAB_ROOTS (TPM roots PEM)  LAB_IMAGES (IMAGE[:KERNEL],...)  LAB_OPERATORS (0x..,...)
//   LAB_REGISTRY  LAB_PAYMASTER  LAB_VERIFIER_KEY  LAB_BUNDLER_KEY
import http from "node:http";
import fs from "node:fs";
import { createTunnelHub } from "../../relay/tunnel.js";
import { hostSponsor, hostSponsorRouter } from "../../relay/host-sponsor.mjs";
const E = process.env, origin = E.LAB_ORIGIN, registry = E.LAB_REGISTRY;
const chain = await import("../../windows/node/chain.mjs");   // reads the same chain copy: BASE_RPC and BASE_RPCS are set to it
await chain.resolveAddresses();
const say = (m) => console.log(new Date().toISOString().slice(11, 19) + " " + m);
const ownerOf = async (name) => {
  try { const e = await chain.readEnclave(chain.enclaveIdOf(`${origin}/t/${name}`)); return /^0x0+$/.test(String(e.operator)) ? "" : String(e.operator).toLowerCase(); }
  catch (e) { say("registry read failed: " + String(e.shortMessage || e.message).slice(0, 120)); return ""; }
};
const hub = createTunnelHub({ attest: { linuxHost: { ekRoots: fs.readFileSync(E.LAB_ROOTS, "utf8"), images: E.LAB_IMAGES.split(","), labTpmMakers: (E.LAB_TPM_MAKERS || "00001014").split(",") } },
  operatorFor: ownerOf, tunnelOrigin: origin, ownerOnly: { chainId: 8453, registry: () => registry },
  linuxHostOperators: (E.LAB_OPERATORS || "").toLowerCase().split(","), ownerRecheckMs: 15000,
  onChange: () => { for (const r of hub.origins()) say("ROW " + JSON.stringify(r).slice(0, 900)); } });
const sponsor = hostSponsor({ hub, endpointOf: (n) => `${origin}/t/${n}`, ownerOf, verifierKey: E.LAB_VERIFIER_KEY, bundlerKey: E.LAB_BUNDLER_KEY,
  paymaster: E.LAB_PAYMASTER, registry, rpc: E.LAB_RPC, log: say });
const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); say(`  -> ${status} ${JSON.stringify(body).slice(0, 300)}`); };
const readBody = (req, max) => new Promise((ok, no) => { const b = []; let n = 0; req.on("data", (c) => { n += c.length; if (n > max) { no(new Error("too large")); req.destroy(); } else b.push(c); }); req.on("end", () => ok(Buffer.concat(b))); req.on("error", no); });
const router = hostSponsorRouter({ sponsor, json, readBody });
const server = http.createServer(async (q, r) => { say(`${q.method} ${q.url.slice(0, 80)}`);
  try { if (await router(q, r, new URL(q.url, origin))) return; } catch (e) { say("sponsor route failed: " + e.message); }
  r.statusCode = 404; r.end(); });
server.on("upgrade", (q, s, h) => { say(`UPGRADE ${q.url.slice(0, 60)} as ${q.headers["x-metal-name"]}`); hub.handleUpgrade(q, s, h); });
server.listen(Number(E.LAB_PORT), "127.0.0.1", () => say(`lab relay on 127.0.0.1:${E.LAB_PORT} as ${origin}; sponsor verifier ${sponsor.verifier}, bundler ${sponsor.bundler}`));
