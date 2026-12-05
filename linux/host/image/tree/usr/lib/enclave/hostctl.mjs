// /usr/lib/enclave/hostctl.mjs OP [NAME] - one request to the host service's control socket; prints its answer.
import net from "node:net";
const [op, name] = process.argv.slice(2);
const c = net.createConnection("/run/enclave/hostd.sock", () => c.write(JSON.stringify({ op, name }) + "\n"));
let s = ""; c.on("data", (x) => { s += x; }); c.on("end", () => { process.stdout.write(s); process.exit(/"ok":true/.test(s) ? 0 : 1); });
c.on("error", (e) => { console.log(JSON.stringify({ ok: false, error: e.message })); process.exit(1); });
