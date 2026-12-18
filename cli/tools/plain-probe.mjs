#!/usr/bin/env node
// plain-probe: load-test one host plain engine (ENCLAVE_NN_SERVE) over its wire protocol (wasm/wasmtime-nn-remote.patch),
// with no guest in between: K concurrent sessions, each a prefill of P token ids and D greedy decode steps.
//
//   node cli/tools/plain-probe.mjs --addr 127.0.0.1:9760 --model qwen4-35b-a3b-gguf [--sessions 1] [--prompt 256]
//                                  [--decode 64] [--seed 1] [--tokens ids.json]
//
// Token ids are synthetic by default (a seeded walk over the first 50k ids): a dense model's speed does not depend
// on what the text means, and nothing here needs a tokenizer. A mixture-of-experts model with an expert cache is
// different: random ids pick experts at random, the worst case for the cache. --tokens gives a real prompt instead
// (a JSON array of ids, e.g. from `llama-tokenize --ids`), and the greedy decode then continues real text.
// Prints one JSON line: time to first token and decode tok/s per session, and the aggregate.
import fs from 'node:fs';
import net from 'node:net';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const [host, port] = String(arg('addr', '127.0.0.1:9760')).split(':');
const model = arg('model', 'qwen4-35b-a3b-gguf');
const K = Number(arg('sessions', 1)), D = Number(arg('decode', 64)), seed = Number(arg('seed', 1));
const REAL = arg('tokens') ? JSON.parse(fs.readFileSync(arg('tokens'), 'utf8')).map(Number) : null;
const P = REAL ? Math.min(Number(arg('prompt', REAL.length)), REAL.length) : Number(arg('prompt', 256));

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u32(b.length), b]); };
const idName = (n) => Buffer.concat([Buffer.from([1]), str(n)]);
const tensorI32 = (ids) => {
  const data = Buffer.alloc(ids.length * 4);
  ids.forEach((v, i) => data.writeInt32LE(v, i * 4));
  return Buffer.concat([Buffer.from([5]), u32(2), u32(1), u32(ids.length), u64(data.length), data]);   // I32 [1, n]
};

// a reader over the socket: await exactly n bytes
function reader(sock) {
  let buf = Buffer.alloc(0), want = null;
  sock.on('data', (d) => { buf = Buffer.concat([buf, d]); pump(); });
  sock.on('error', (e) => { if (want) { const w = want; want = null; w.rej(e); } });
  sock.on('close', () => { if (want) { const w = want; want = null; w.rej(new Error('connection closed')); } });
  function pump() {
    if (want && buf.length >= want.n) { const w = want; want = null; const out = buf.subarray(0, w.n); buf = buf.subarray(w.n); w.res(out); }
  }
  return (n) => new Promise((res, rej) => { want = { n, res, rej }; pump(); });
}
async function status(read) {
  const s = (await read(1))[0];
  if (s === 0) return;
  const n = (await read(4)).readUInt32LE(0);
  throw new Error(`engine: ${(await read(n)).toString('utf8')}`);
}
async function readTensor(read) {
  const ty = (await read(1))[0], rank = (await read(4)).readUInt32LE(0);
  const dims = [];
  for (let i = 0; i < rank; i++) dims.push((await read(4)).readUInt32LE(0));
  const len = Number((await read(8)).readBigUInt64LE(0));
  return { ty, dims, data: await read(len) };
}
async function skipNamed(read) {
  if ((await read(1))[0] === 0) return;
  const n = (await read(4)).readUInt32LE(0);
  for (let i = 0; i < n; i++) { const l = (await read(4)).readUInt32LE(0); await read(l); await readTensor(read); }
}
const argmax = (t) => {   // last row of an Fp32 logits tensor
  const n = t.dims[t.dims.length - 1], off = t.data.length - n * 4;
  let best = 0, bv = -Infinity;
  for (let i = 0; i < n; i++) { const v = t.data.readFloatLE(off + i * 4); if (v > bv) { bv = v; best = i; } }
  return best;
};

async function session(k) {
  const sock = net.connect({ host, port: Number(port) });
  sock.setNoDelay(true);
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  const read = reader(sock);
  const send = (b) => sock.write(b);
  send(Buffer.concat([Buffer.from('ENN1'), str(model)]));
  await status(read);
  let x = (seed * 7919 + k * 104729) % 50000;
  const prompt = REAL ? REAL.slice(0, P) : Array.from({ length: P }, () => (x = (x * 1103515245 + 12345) % 50000));
  const step = async (ids) => {
    send(Buffer.concat([Buffer.from([1]), idName('tokens'), tensorI32(ids)])); await status(read);
    send(Buffer.from([2, 0])); await status(read); await skipNamed(read);
    send(Buffer.concat([Buffer.from([3]), idName('logits')])); await status(read);
    return argmax(await readTensor(read));
  };
  const t0 = performance.now();
  let tok = await step(prompt);
  const ttft = performance.now() - t0, t1 = performance.now();
  for (let i = 0; i < D; i++) tok = await step([tok]);
  const dec = (performance.now() - t1) / 1000;
  sock.end();
  return { session: k, ttft_ms: Math.round(ttft), decode_tok_s: +(D / dec).toFixed(2) };
}

const t0 = performance.now();
const per = await Promise.all(Array.from({ length: K }, (_, k) => session(k)));
const wall = (performance.now() - t0) / 1000;
console.log(JSON.stringify({ addr: `${host}:${port}`, model, sessions: K, prompt: P, decode: D,
  aggregate_decode_tok_s: +per.reduce((a, s) => a + s.decode_tok_s, 0).toFixed(2), wall_s: +wall.toFixed(1), per }));
