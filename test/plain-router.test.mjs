import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sessionModel, parseArgs, targetFor } from '../cli/plain-router.mjs';

const header = (name) => { const n = Buffer.from(name); const b = Buffer.alloc(8 + n.length); b.write('ENN1', 0, 'latin1'); b.writeUInt32LE(n.length, 4); n.copy(b, 8); return b; };

test('sessionModel reads the model a wasi-nn remote session opens, waiting for the whole header', () => {
  const h = header('run-current');
  for (let i = 0; i < h.length; i++) assert.equal(sessionModel(h.subarray(0, i)), null);
  assert.equal(sessionModel(h), 'run-current');
  assert.equal(sessionModel(Buffer.concat([h, Buffer.from([2, 9, 9])])), 'run-current');
  assert.throws(() => sessionModel(Buffer.from('GET / HTTP/1.1')), /not a wasi-nn remote client/);
  const big = Buffer.alloc(8); big.write('ENN1', 0, 'latin1'); big.writeUInt32LE(100000, 4);
  assert.throws(() => sessionModel(big), /name length/);
});

test('parseArgs takes loopback addresses only; an unnamed model goes to the default copy', () => {
  const a = parseArgs(['--listen', '127.0.0.1:9744=127.0.0.1:9714', '--route', 'run-current=127.0.0.1:9754']);
  assert.deepEqual(targetFor('run-current', a.routes, a.listen[0].def), { host: '127.0.0.1', port: 9754 });
  assert.deepEqual(targetFor('qwen4-35b-a3b-gguf', a.routes, a.listen[0].def), { host: '127.0.0.1', port: 9714 });
  assert.throws(() => parseArgs(['--listen', '0.0.0.0:9744=127.0.0.1:9714']), /loopback/);
  assert.throws(() => parseArgs(['--route', 'x=10.0.0.1:1', '--listen', '127.0.0.1:1=127.0.0.1:2']), /loopback/);
  assert.throws(() => parseArgs([]), /nothing to listen/);
});

test('the router joins each session to the copy of the model it names, bytes unchanged both ways', async () => {
  const seen = [];
  const copy = (tag) => new Promise((res) => {
    const s = net.createServer((c) => {
      let got = Buffer.alloc(0);
      c.on('data', (d) => { got = Buffer.concat([got, d]); if (got.length >= 8 + got.readUInt32LE(4) + 1) { seen.push([tag, got]); c.write(`${tag}:ok`); } });
    }).listen(0, '127.0.0.1', () => res(s));
  });
  const main = await copy('main'), small = await copy('small');
  const free = await new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const r = spawn(process.execPath, [fileURLToPath(new URL('../cli/plain-router.mjs', import.meta.url)), '--listen', `127.0.0.1:${free}=127.0.0.1:${main.address().port}`,
    '--route', `run-current=127.0.0.1:${small.address().port}`]);
  await new Promise((res) => r.stdout.on('data', (d) => /listening/.test(d) && res()));
  const ask = (name) => new Promise((res, rej) => {
    const c = net.connect(free, '127.0.0.1', () => { const h = header(name); c.write(h.subarray(0, 3)); setTimeout(() => c.write(Buffer.concat([h.subarray(3), Buffer.from([7])])), 20); });
    c.on('data', (d) => { res(String(d)); c.end(); }); c.on('error', rej);
  });
  assert.equal(await ask('run-current'), 'small:ok');
  assert.equal(await ask('qwen4-35b-a3b-gguf'), 'main:ok');
  assert.deepEqual(seen.map(([t, b]) => [t, b.subarray(8, 8 + b.readUInt32LE(4)).toString(), b.at(-1)]), [['small', 'run-current', 7], ['main', 'qwen4-35b-a3b-gguf', 7]]);
  // a copy that is down: the session is closed, not answered by another copy
  small.close();
  await new Promise((r2) => small.on('close', r2));
  const down = await new Promise((res) => { const c = net.connect(free, '127.0.0.1', () => c.write(Buffer.concat([header('run-current'), Buffer.from([1])]))); let d = ''; c.on('data', (x) => d += x); c.on('close', () => res(d)); c.on('error', () => {}); });
  assert.equal(down, '');
  r.kill(); main.close();
});
