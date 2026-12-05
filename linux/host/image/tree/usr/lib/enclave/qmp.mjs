// /usr/lib/enclave/qmp.mjs SOCKET COMMAND - one QEMU monitor command (system_powerdown, quit) to a guest's socket.
import net from "node:net";
const [sock, cmd] = process.argv.slice(2);
if (!/^[a-z_]+$/.test(cmd || "")) { console.error("usage: qmp.mjs SOCKET COMMAND"); process.exit(2); }
const c = net.createConnection(sock); let step = 0;
c.on("data", () => { if (step === 0) c.write('{"execute":"qmp_capabilities"}\n'); else if (step === 1) c.write(JSON.stringify({ execute: cmd }) + "\n"); else c.end(); step++; });
c.on("error", (e) => { console.error(String(e.message)); process.exit(1); });
setTimeout(() => process.exit(step > 1 ? 0 : 1), 5000).unref();
