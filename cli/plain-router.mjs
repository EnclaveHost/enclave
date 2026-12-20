#!/usr/bin/env node
// The plain-copy router: with Shield off, a guest model named in ENCLAVE_PLAIN_MODELS_EXTRA as name=dir@GPU-UUID runs
// on a plain copy of its own, on that card, instead of beside the main model. The guest's runtime sends every plain
// session to its replica's one address (wasmtime-nn-remote.patch); this listens at that address in front of the main
// copy, reads the model the session names in its first bytes ("ENN1", u32 LE length, name), and joins the connection
// to that model's own copy, or to the main copy for any other name. Host-side only, like the copies themselves: the
// guest and its measured image are unchanged.
//
// Why (2026-12-20): a 306M model loaded beside the 35B on the V100 had no room for its KV pool once the 35B's pool had
// grown, and on the masked Shield path it shared the busy card through masked round trips (12.7 tok/s, against about
// 170 per stream for the same checkpoint in llama.cpp on the RTX 3070 Ti).
//
//   node cli/plain-router.mjs --listen 127.0.0.1:9744=127.0.0.1:9714 [--listen …] --route run-current=127.0.0.1:9754 [--route …]
//
// A copy that cannot be reached closes the session: the guest sees an error, never an answer from another model.
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const MAGIC = 'ENN1';
const MAX_NAME = 256;

/** The model a remote session opens: null until the header is complete. Throws on anything that is not one. */
export function sessionModel(buf) {
  const head = buf.subarray(0, 4).toString('latin1');
  if (!MAGIC.startsWith(head)) throw new Error('not a wasi-nn remote client');
  if (buf.length < 8) return null;
  const n = buf.readUInt32LE(4);
  if (n === 0 || n > MAX_NAME) throw new Error(`bad model name length ${n}`);
  if (buf.length < 8 + n) return null;
  return buf.subarray(8, 8 + n).toString('utf8');
}

const hostPort = (s, what) => {
  const m = /^(127\.0\.0\.1|localhost):(\d{1,5})$/.exec(s);
  if (!m || +m[2] < 1 || +m[2] > 65535) throw new Error(`${what} ${s}: not 127.0.0.1:PORT (the router only joins loopback copies)`);
  return { host: '127.0.0.1', port: +m[2] };
};

export function parseArgs(argv) {
  const listen = [], routes = new Map();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--listen' || a === '--route') {
      if (!v || !v.includes('=')) throw new Error(`${a} takes ${a === '--listen' ? 'ADDR=DEFAULT' : 'NAME=ADDR'}`);
      const [k, t] = [v.slice(0, v.indexOf('=')), v.slice(v.indexOf('=') + 1)];
      if (a === '--listen') listen.push({ at: hostPort(k, '--listen'), def: hostPort(t, '--listen default') });
      else {
        if (!/^[A-Za-z0-9._-]+$/.test(k)) throw new Error(`--route ${k}: not a volume name`);
        routes.set(k, hostPort(t, '--route'));
      }
      i++;
    } else throw new Error(`unknown argument ${a}`);
  }
  if (!listen.length) throw new Error('nothing to listen on (--listen)');
  return { listen, routes };
}

export function targetFor(name, routes, def) {
  return routes.get(name) || def;
}

function serve({ listen, routes }, log = (s) => process.stdout.write(s + '\n')) {
  for (const { at, def } of listen) {
    const srv = net.createServer((c) => {
      c.setNoDelay(true);
      let buf = Buffer.alloc(0), up = null;
      const close = () => { c.destroy(); up?.destroy(); };
      c.on('error', close);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        let name;
        try { name = sessionModel(buf); } catch (e) { log(`refused a connection on ${at.port}: ${e.message}`); return close(); }
        if (name === null) {
          if (buf.length > 8 + MAX_NAME) close();
          return;
        }
        c.off('data', onData); c.pause();
        const t = targetFor(name, routes, def);
        up = net.connect(t.port, t.host, () => {
          up.setNoDelay(true);
          up.write(buf);
          c.pipe(up); up.pipe(c); c.resume();
        });
        up.on('error', (e) => { log(`${name}: ${t.host}:${t.port} unreachable (${e.code || e.message}); session closed`); close(); });
        up.on('close', () => c.destroy());
        c.on('close', () => up.destroy());
      };
      c.on('data', onData);
    });
    srv.listen(at.port, at.host, () => log(`plain-router: listening ${at.host}:${at.port} -> default ${def.host}:${def.port}`
      + [...routes].map(([n, t]) => `, ${n} -> ${t.host}:${t.port}`).join('')));
    srv.on('error', (e) => { log(`plain-router: ${at.host}:${at.port}: ${e.message}`); process.exit(1); });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { serve(parseArgs(process.argv.slice(2))); } catch (e) { process.stderr.write(`plain-router: ${e.message}\n`); process.exit(2); }
}
