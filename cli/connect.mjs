// `enclave connect`: reach one attested guest from this machine, through a loopback proxy that trusts nothing it
// has not verified. The guest's front terminates TLS on a key that never leaves it, so:
//   1. fetch /.well-known/enclave-attestation with a fresh nonce on a discovery connection, taking the key from
//      THAT handshake (never from the document), and judge it; a refused verdict means nothing is ever forwarded;
//   2. pin the judged key: every later connection must present exactly it before a request is attached to it;
//   3. a connection that presents another key (the guest restarted) is dropped and the guest is attested again;
//      only a fresh passing verdict moves the pin.
// What is served locally: an HTTP + WebSocket origin on 127.0.0.1 (refusing foreign Host/Origin headers, so a web
// page cannot reach it by DNS rebinding or a cross-site request), and optional TCP/UDP ports carried through the
// front's /.well-known/enclave-tunnel/{tcp|udp}/{port} upgrade (isolation/m4/PROTECTED-PORTS.md).
// The caller decides what "verified" means (guestVerifier below, or its own function), so the same proxy serves a
// platform deployment, a whole-VM app, or a developer's local guest.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { randomBytes, createHash } from 'node:crypto';
import { startConnector, parseBindings } from '../isolation/m2/port-connector.mjs';
import { WebSocketServer } from 'ws';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const MAX_DOC = 2 * 1024 * 1024;
const GUEST_BUSY = /attestation busy; retry|too many concurrent report requests/, GUEST_BUSY_RETRIES = 5;   // network/guest-probe.mjs
const DROP_UP = ['proxy-authorization', 'proxy-connection', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip'];
const DROP_DOWN = ['strict-transport-security', 'alt-svc'];
export class PinMismatch extends Error {}
export const CONNECT_PATH = '/.well-known/enclave-connect';
// MANY STREAMS, ONE SOCKET. A browser opens at most six HTTP/1.1 connections to an origin, and this loopback origin is
// plain HTTP, so HTTP/1.1: a seventh chat streaming at once waited inside the browser - unsent - until an older one
// finished. WebSockets have their own, far larger allowance, so a page may carry its requests over one, here: text
// {id, method, path, headers, body} -> text {id, status, headers}, then binary frames [u32 id LE][bytes], then text
// {id, end: true} (or {id, error}); {id, cancel: true} drops one. Answered by this proxy, never forwarded; each request
// goes to the guest like any other, through the pinned agent.
export const MUX_PATH = '/.well-known/enclave-connect/mux';

// verify(doc, spki, nonce) -> { ok, reason?, measurement?, format? }. Throws only on a usage error.
// relocate() -> { host?, port, verify, moved? } | null: where the guest is now, when the one this proxy attested stopped
// answering (a local guest started again under the same name comes back on another port, often with another
// measurement). The caller decides, from its own records, what the new guest must be; it is attested from scratch
// against that before anything is forwarded to it. null: nothing new to try yet.
export async function startConnect({ host, port = 443, servername = host, verify, listen = { host: '127.0.0.1', port: 0 },
  serveHttp = true, ports = null, gamestream = false, portHost = '127.0.0.1', authorization = null, stateFile = null, log = () => {}, connect = tls.connect,
  relocate = null, describe = null, localFiles = {}, intercept = null, debug = !!process.env.ENCLAVE_CONNECT_DEBUG } = {}) {
  if (typeof verify !== 'function') throw new Error('connect needs a verifier');
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('connect needs a guest host and port');
  if (!/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(listen.host)) throw new Error('the local origin binds only to a 127.x loopback address');
  if (ports) parseBindings(ports);
  if (!serveHttp && !ports && !gamestream) throw new Error('nothing to serve: --no-http needs --port or --gamestream');
  const sni = isIP(servername) ? undefined : servername;
  let remoteOrigin = `https://${servername}${port === 443 ? '' : ':' + port}`;
  // a guest that is not there at all (refused, reset, timed out), as opposed to one that answered wrongly
  const GONE = /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|guest TLS timeout|socket hang up/;
  let moving = null;
  // the guest stopped answering: ask the caller where it is now, and move there only on a fresh passing verdict
  function relocated() {
    if (!relocate) return Promise.resolve(false);
    if (moving) return moving;
    moving = (async () => {
      const to = await relocate();
      if (!to || ((to.host || host) === host && to.port === port)) return false;
      const was = { host, port, verify, remoteOrigin, current };
      host = to.host || host; port = to.port; verify = to.verify;
      remoteOrigin = `https://${servername}${port === 443 ? '' : ':' + port}`;
      current = null;
      log(`guest at ${was.host}:${was.port} is gone; attesting its replacement at ${host}:${port}`);
      // the move holds only on a passing verdict: a replacement that is still starting, or that does not verify,
      // leaves the proxy where it was, so the next request asks again
      try { await attest(); to.moved?.(); return true; }
      catch (e) { ({ host, port, verify, remoteOrigin, current } = was); throw e; }
    })().finally(() => { moving = null; });
    return moving;
  }

  // One TLS connection. With a pin, it is handed over only after the handshake showed exactly that key; there is
  // no session cache (a resumed TLS 1.3 handshake shows no certificate), so every connection shows its key.
  const dial = (pin) => new Promise((resolve, reject) => {
    const s = connect({ host, port, servername: sni, rejectUnauthorized: false, session: undefined, ALPNProtocols: ['http/1.1'], allowHalfOpen: true });
    let settled = false;
    const done = (e, v) => { if (settled) return; settled = true; s.setTimeout(0); e ? (s.destroy(), reject(e)) : resolve(v); };
    s.setTimeout(15000, () => done(new Error('guest TLS timeout')));
    s.once('error', (e) => done(e));
    s.once('secureConnect', () => {
      const key = s.getPeerX509Certificate()?.publicKey.export({ type: 'spki', format: 'der' });
      if (!key) return done(new Error('the guest showed no TLS key'));
      if (pin && !key.equals(pin)) return done(new PinMismatch(`guest TLS key ${sha(key).slice(0, 16)}… is not the attested ${sha(pin).slice(0, 16)}…`));
      done(null, { socket: s, spki: key });
    });
  });

  let current = null, flight = null;    // current: { pin, verdict, at }
  let localOrigin = '', localHost = '', server = null, stopPorts = null;
  async function fetchEvidence() {
    const nonce = randomBytes(32), { socket, spki } = await dial(null);
    const doc = await new Promise((resolve, reject) => {
      const req = https.request({ host, port, method: 'GET', path: `/.well-known/enclave-attestation?nonce=${nonce.toString('hex')}`,
        headers: { host: servername, accept: 'application/json' }, createConnection: () => socket }, (res) => {
        const chunks = []; let size = 0;
        res.on('data', (b) => { size += b.length; if (size > MAX_DOC) res.destroy(new Error('oversized attestation document')); else chunks.push(b); });
        res.once('error', reject);
        res.once('end', () => {
          if (res.statusCode !== 200) {
            const text = Buffer.concat(chunks).toString('utf8', 0, 300).trim();
            return reject(Object.assign(new Error(`attestation endpoint answered HTTP ${res.statusCode}${text ? `: ${text}` : ''}`), { busy: GUEST_BUSY.test(text) }));
          }
          try { resolve(JSON.parse(Buffer.concat(chunks))); } catch { reject(new Error('attestation document is not JSON')); }
        });
      });
      req.setTimeout(30000, () => req.destroy(new Error('attestation timeout')));
      req.once('error', reject);
      req.end();
    }).finally(() => socket.destroy());
    return { doc, spki, nonce };
  }
  function attest() {
    if (flight) return flight;
    flight = (async () => {
      // a guest's hardware report is a shared, rate-limited resource: a busy answer is waited out, a bounded number of times
      let evidence;
      for (let i = 0; ; i++) {
        try { evidence = await fetchEvidence(); break; }
        catch (e) { if (!e.busy || i >= GUEST_BUSY_RETRIES) throw e; log(`guest attestation busy; retrying in ${3 * (i + 1)}s`); await new Promise((r) => setTimeout(r, 3000 * (i + 1))); }
      }
      const { doc, spki, nonce } = evidence;
      const verdict = await verify(doc, spki, nonce);
      if (!verdict?.ok) throw new Error(`attestation refused: ${verdict?.reason || 'no reason given'}`);
      const moved = current && !current.pin.equals(spki);
      current = { pin: spki, verdict, at: new Date().toISOString() };
      log(`${moved ? 'guest restarted: new key attested' : 'attested'}: ${verdict.format || 'report'}${verdict.measurement ? ` measurement ${verdict.measurement.slice(0, 16)}…` : ''}; TLS key sha256:${sha(spki).slice(0, 16)}… pinned`);
      writeState();
      return current;
    })().finally(() => { flight = null; });
    return flight;
  }
  async function pinned() {
    let at;
    try { at = current || await attest(); return (await dial(at.pin)).socket; }
    catch (e) {
      if (GONE.test(e.message || e.code || '')) {
        let why = e;
        try { if (await relocated()) return (await dial(current.pin)).socket; }
        catch (e2) { if (!GONE.test(e2.message || e2.code || '')) throw e2; why = e2; }   // the replacement is still starting
        throw Object.assign(new Error(`the guest is not answering (${why.code || why.message}); this proxy reconnects when it is back`), { gone: true });
      }
      if (!(e instanceof PinMismatch)) throw e;
      log(`${e.message}; attesting again`);
      if (current === at) current = null;
      return (await dial((current || await attest()).pin)).socket;
    }
  }
  class PinnedAgent extends https.Agent {
    createConnection(options, cb) { pinned().then((s) => cb(null, s), cb); return undefined; }
  }
  // 64: every chat streaming at once holds one (MUX_PATH carries them past the browser's six per origin)
  const agent = new PinnedAgent({ keepAlive: true, maxSockets: 64 }), upgradeAgent = new PinnedAgent({ keepAlive: false });

  // Fail fast: no local port opens before the first passing verdict.
  await attest();

  const allowed = (req) => req.headers.host === localHost && (!req.headers.origin || req.headers.origin === localOrigin);
  function upHeaders(req) {
    const h = { ...req.headers, host: servername };
    for (const k of DROP_UP) delete h[k];
    if (h.origin) h.origin = remoteOrigin;
    if (h.referer?.startsWith(localOrigin + '/')) h.referer = remoteOrigin + h.referer.slice(localOrigin.length);
    if (authorization) h.authorization = authorization;
    return h;
  }
  function downHeaders(headers) {
    const h = { ...headers };
    for (const k of DROP_DOWN) delete h[k];
    if (typeof h.location === 'string' && (h.location === remoteOrigin || h.location.startsWith(remoteOrigin + '/')))
      h.location = localOrigin + h.location.slice(remoteOrigin.length);
    // a cookie scoped to the app's public name would never come back to 127.0.0.1
    if (h['set-cookie']) h['set-cookie'] = h['set-cookie'].map((c) => c.replace(/;\s*domain=[^;]*/ig, ''));
    return h;
  }
  const refuse = (res, code, msg) => { if (!res.headersSent) res.writeHead(code, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); res.end(msg + '\n'); };

  if (serveHttp) {
    server = http.createServer((req, res) => {
      if (!allowed(req)) return refuse(res, 403, 'refused: this proxy serves only its own loopback origin');
      // this proxy's own verdict, answered here and never forwarded: what it checked before it served anything,
      // so an app page can show the proof a user's own machine produced next to the report it fetches itself
      // files the caller serves from this machine (the verifier the dialog runs), likewise never forwarded
      const lf = req.method === 'GET' && Object.hasOwn(localFiles, req.url.split('?')[0]) ? localFiles[req.url.split('?')[0]] : null;
      if (lf) {
        if (lf.handler) {   // an answer computed on this machine per request (the GPU's evidence over the page's nonce)
          return Promise.resolve().then(() => lf.handler(new URL(req.url, 'http://local'))).then((r) => {
            res.writeHead(200, { 'content-type': r.type || 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
            res.end(r.body);
          }, (e) => refuse(res, 500, e.message));
        }
        let body; try { body = lf.body ?? fs.readFileSync(lf.file); } catch (e) { return refuse(res, 404, `not available: ${e.message}`); }
        res.writeHead(200, { 'content-type': lf.type || 'application/octet-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
        return res.end(body);
      }
      if (req.method === 'GET' && req.url.split('?')[0] === CONNECT_PATH) {
        const at = current;
        res.writeHead(at ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(at ? { verifiedBy: 'enclave connect on this machine', ok: true, format: at.verdict.format || null,
          measurement: at.verdict.measurement || null, spkiSha256: sha(at.pin), attestedAt: at.at, remote: remoteOrigin,
          ...(describe ? describe() : {}) } : { ok: false, error: 'not attested yet' }) + '\n');
      }
      // intercept(req) -> { before(body), after(body, status) } | null: work this machine does around one request
      // (Shield on frees a card before the guest needs it); the body is buffered (small requests only) so both see it
      const hook = intercept ? intercept(req) : null;
      if (hook) {
        const chunks = []; let size = 0;
        req.on('data', (c) => { size += c.length; if (size <= 65536) chunks.push(c); });
        req.on('end', async () => {
          if (size > 65536) return refuse(res, 413, 'request too large');
          const body = Buffer.concat(chunks);
          try { await hook.before?.(body); } catch (e) { return refuse(res, 503, `could not prepare this machine: ${e.message}`); }
          const up = https.request({ host, port, method: req.method, path: req.url, headers: { ...upHeaders(req), 'content-length': body.length }, agent }, (reply) => {
            res.writeHead(reply.statusCode, reply.statusMessage, downHeaders(reply.headers));
            reply.pipe(res);
            reply.on('end', () => { Promise.resolve().then(() => hook.after?.(body, reply.statusCode)).catch((e) => log(`after ${req.url}: ${e.message}`)); });
          });
          up.once('error', (e) => refuse(res, 502, e.message));
          up.end(body);
        });
        return;
      }
      const up = https.request({ host, port, method: req.method, path: req.url, headers: upHeaders(req), agent }, (reply) => {
        res.writeHead(reply.statusCode, reply.statusMessage, downHeaders(reply.headers));
        reply.pipe(res);
      });
      up.once('error', (e) => {
        // a page load while the guest restarts: a page that tries again by itself, so the tab comes back on its own
        if (e.gone && req.method === 'GET' && /text\/html/.test(req.headers.accept || '') && !res.headersSent) {
          res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '3' });
          return res.end('<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Reconnecting</title>' +
            '<body style="font:15px system-ui,sans-serif;margin:3em;color:#888;background:#1a1a1a">' +
            '<p>The app is restarting. This page reloads when it is back.</p></body>\n');
        }
        refuse(res, e.gone || e instanceof PinMismatch || /attestation/.test(e.message) ? 503 : 502, e.message);
      });
      res.once('close', () => { if (!res.writableFinished) up.destroy(); });
      req.pipe(up);
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 32 << 20 });
    server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {});
      if (!allowed(req)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
      if (req.url.split('?')[0] === MUX_PATH) { wss.handleUpgrade(req, socket, head, (ws) => muxSession(ws, req)); return; }
      const up = https.request({ host, port, method: req.method, path: req.url, headers: upHeaders(req), agent: upgradeAgent });
      up.once('upgrade', (res, remote, rest) => {
        const lines = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}\r\n`);
        socket.write(`HTTP/1.1 101 ${res.statusMessage || 'Switching Protocols'}\r\n${lines.join('')}\r\n`);
        if (head.length) remote.write(head);
        if (rest.length) socket.write(rest);
        socket.pipe(remote); remote.pipe(socket);
        remote.on('error', () => socket.destroy()); socket.on('close', () => remote.destroy()); remote.on('close', () => socket.destroy());
      });
      up.once('response', (res) => { res.resume(); socket.end(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\nConnection: close\r\n\r\n`); });
      up.once('error', (e) => socket.end(`HTTP/1.1 ${/attestation|key/.test(e.message) ? 503 : 502} Bad Gateway\r\nConnection: close\r\n\r\n${e.message}\n`));
      up.end();
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(listen.port, listen.host, resolve); });
    localHost = `${listen.host}:${server.address().port}`; localOrigin = `http://${localHost}`;
  }

  function muxSession(ws, upReq) {
    const live = new Map();
    const sendJson = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m; try { m = JSON.parse(data.toString('utf8')); } catch { return; }
      const id = m && Number.isInteger(m.id) && m.id >= 0 && m.id < 2 ** 32 ? m.id : null;
      if (id === null) return;
      if (m.cancel) { live.get(id)?.destroy(); live.delete(id); return; }
      const path = typeof m.path === 'string' && m.path.startsWith('/') ? m.path : null;
      const method = typeof m.method === 'string' && /^[A-Z]{3,7}$/.test(m.method) ? m.method : 'GET';
      if (!path || path.startsWith(MUX_PATH)) return sendJson({ id, error: 'bad request' });
      // the page's own request headers, as the browser sent them on the upgrade (cookies, language), with the call's
      const fake = { headers: { ...upReq.headers, ...(m.headers && typeof m.headers === 'object' ? Object.fromEntries(Object.entries(m.headers).map(([k, v]) => [k.toLowerCase(), String(v)])) : {}) } };
      for (const k of ['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']) delete fake.headers[k];
      const body = typeof m.body === 'string' ? Buffer.from(m.body, 'utf8') : null;
      if (body) fake.headers['content-length'] = String(body.length); else delete fake.headers['content-length'];
      const up = https.request({ host, port, method, path, headers: upHeaders(fake), agent }, (reply) => {
        sendJson({ id, status: reply.statusCode, headers: downHeaders(reply.headers) });
        reply.on('data', (c) => { if (ws.readyState !== 1) return; const f = Buffer.allocUnsafe(4 + c.length); f.writeUInt32LE(id, 0); c.copy(f, 4); ws.send(f, { binary: true }); });
        reply.on('end', () => { live.delete(id); sendJson({ id, end: true }); });
        reply.on('error', (e) => { live.delete(id); sendJson({ id, error: e.message }); });
      });
      live.set(id, up);
      up.once('error', (e) => { live.delete(id); sendJson({ id, error: e.message }); });
      up.end(body || undefined);
    });
    ws.on('close', () => { for (const r of live.values()) r.destroy(); live.clear(); });
    ws.on('error', () => {});
  }

  // A raw port: one pinned connection per local TCP connection or UDP peer, upgraded to the front's tunnel.
  // ENCLAVE_CONNECT_DEBUG=1: one line per tunnel when it opens and when it closes (lifetime, bytes each way, why)
  let tunnels = 0;
  const traceTunnel = (socket, what) => {
    const n = ++tunnels, t0 = Date.now(); let up = 0, down = 0, why = 'closed';
    const write = socket.write.bind(socket);
    socket.write = (chunk, ...rest) => { up += chunk.length; return write(chunk, ...rest); };
    socket.on('data', (b) => { down += b.length; });
    socket.once('end', () => { why = 'guest ended it'; });
    socket.once('timeout', () => { why = 'idle timeout'; });
    socket.once('error', (e) => { why = `error: ${e.message}`; });
    log(`tunnel #${n} ${what} open`);
    // a long-lived tunnel (a UDP association) also reports its traffic once a second while it moves or stalls
    let last = [0, 0], quiet = 0;
    const tick = setInterval(() => {
      const d = [up - last[0], down - last[1]]; last = [up, down];
      if (d[0] || d[1]) { quiet = 0; log(`tunnel #${n} ${what} +${d[0]} B up, +${d[1]} B down`); }
      else if (++quiet === 2) log(`tunnel #${n} ${what} silent (no bytes either way for 2s)`);
    }, 1000); tick.unref();
    socket.once('close', () => { clearInterval(tick); log(`tunnel #${n} ${what} ${why} after ${((Date.now() - t0) / 1000).toFixed(1)}s, up ${up} B, down ${down} B`); });
  };
  const tunnel = (protocol, remotePort) => new Promise((resolve, reject) => {
    const req = https.request({ host, port, method: 'GET', agent: upgradeAgent, path: `/.well-known/enclave-tunnel/${protocol}/${remotePort}`,
      headers: { host: servername, connection: 'Upgrade', upgrade: 'enclave-port/1', ...(authorization ? { authorization } : {}) } });
    req.setTimeout(15000, () => req.destroy(new Error('tunnel upgrade timeout')));
    req.once('upgrade', (res, socket, head) => {
      if (res.statusCode !== 101 || String(res.headers.upgrade).toLowerCase() !== 'enclave-port/1') { socket.destroy(); return reject(new Error('invalid tunnel upgrade')); }
      req.setTimeout(0); socket.setTimeout(0);
      if (head.length) socket.unshift(head);
      if (debug) traceTunnel(socket, `${protocol}:${remotePort}`);
      resolve(socket);
    });
    req.once('response', (res) => { res.resume(); reject(new Error(`tunnel ${protocol}:${remotePort} refused: HTTP ${res.statusCode}`)); });
    req.once('error', reject);
    req.end();
  });
  if (ports) {
    try { stopPorts = await startConnector(ports, tunnel, { host: portHost, log, renewSilentMs: 2000, supersedeMs: 5000 }); }
    catch (e) { server?.close(); throw e; }
  }
  // Moonlight: the GameStream gateway an Enclave edge runs (network/wg-provider/gamestream.mjs), so UDP rides as a flow
  // of lanes (late datagrams dropped, stalled lanes bypassed) and a restarted stream supersedes its old associations,
  // instead of one plain tunnel per port. Every tunnel it opens is one of ours: attested, on the pinned key.
  let gs = null;
  if (gamestream) {
    try {
      const { createGameStream } = await import('../network/wg-provider/gamestream.mjs');
      gs = await createGameStream({ route: (n) => (n === servername ? 'pinned' : null), host: portHost, log, renewSilentMs: 2000,
        connect: async () => { const s = await pinned(); s.setNoDelay(true); return s; },
        // one app: a client that names nothing (Moonlight given an address) is this app's
        ask: async () => ({ name: servername, age: 0 }) });
      log(`gamestream: Moonlight PC ${portHost} (TCP ${gs.ports.https}, ${gs.ports.http}, ${gs.ports.rtsp}; UDP ${gs.ports.udp.join(', ')} as flows)`);
    } catch (e) { stopPorts?.(); server?.close(); throw e; }
  }

  function writeState() {
    if (!stateFile) return;
    const state = { url: localOrigin || null, remote: remoteOrigin, ports: ports ? { host: portHost, bindings: parseBindings(ports) } : null, pid: process.pid,
      spkiSha256: current ? sha(current.pin) : null, measurement: current?.verdict.measurement || null, format: current?.verdict.format || null, attestedAt: current?.at || null };
    const tmp = stateFile + '.tmp';
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
    fs.renameSync(tmp, stateFile);
  }
  writeState();

  const stop = () => {
    stopPorts?.(); gs?.close(); agent.destroy(); upgradeAgent.destroy();
    if (server) { server.close(); server.closeAllConnections?.(); }
  };
  return { url: localOrigin || null, remote: remoteOrigin, stop, attestation: () => current, reattest: attest, setIntercept: (f) => { intercept = f; } };
}

// The verifier for Enclave's own guests: the guest-domain format (isolation/m2/judge.mjs) and the whole-VM format
// (network/snp-vm-app.mjs). Every expectation is the caller's own; none comes from the guest being judged.
//   hostData        the deployment id (0x + 64 hex) the report's HOST_DATA must equal; null only with unbound:true
//   measurements    96-hex launch measurement(s): exactly one for a guest domain, the version's list for a whole VM
//   appSha          64-hex AppID (guest domain); runtime: the runtime identity object (optional, guest domain)
//   minTcb          {Product:{…}} floor; default the published fleet floor (verifier/metal-box.mjs TCB_FLOORS)
//   vcek / amdChain AMD collateral held locally ({product: pem}); kds: may AMD KDS be contacted (default: when no VCEK)
export async function guestVerifier({ hostData = null, unbound = false, measurements = [], appSha = null, runtime, minTcb, vcek = null, amdChain = null, kds } = {}) {
  if (hostData !== null && !/^0x[0-9a-f]{64}$/.test(hostData)) throw new Error('the deployment id must be 0x + 64 lowercase hex');
  if (hostData === null && !unbound) throw new Error('name the deployment the report must be bound to, or pass --unbound for a development guest');
  if (/^0x0{64}$/.test(hostData || '')) throw new Error('an all-zero deployment id names nothing');
  if (!measurements.length || !measurements.every((m) => /^[0-9a-f]{96}$/.test(m))) throw new Error('at least one expected launch measurement (96 hex) is required');
  const [{ judge }, vm, { seedCertChain }, { TCB_FLOORS }] = await Promise.all([import('../isolation/m2/judge.mjs'), import('../network/snp-vm-app.mjs'),
    import('../relay/snp-verify.mjs'), import('../verifier/metal-box.mjs')]);
  for (const [product, pem] of Object.entries(amdChain || {})) seedCertChain(product, pem);   // refused unless its ARK is the pinned root
  const floor = minTcb ?? structuredClone(TCB_FLOORS), useKds = kds ?? !vcek;
  return async (doc, spki, nonce) => {
    if (doc?.format === vm.SNP_VM_FORMAT) {
      if (!hostData) return { ok: false, format: doc.format, reason: 'a whole-VM report is judged only against a named deployment' };
      const expected = { measurements, runtimeId: vm.snpVmRuntimeId(measurements) };
      const r = await vm.verifySnpVmProof(doc, spki, nonce, { deploymentId: hostData, expected, minTcb: floor, vcek, kds: useKds });
      return { ok: r.ok, format: doc.format, measurement: r.measurement, reason: r.reason };
    }
    if (measurements.length !== 1) return { ok: false, format: doc?.format, reason: 'a guest-domain report is judged against exactly one measurement' };
    if (!/^[0-9a-f]{64}$/.test(appSha || '')) return { ok: false, format: doc?.format, reason: 'a guest-domain report needs the expected AppID (--app-sha)' };
    const v = await judge(doc, spki, nonce, { measurement: measurements[0], appSha, mode: 'trusted', minTcb: floor, vcek: vcek || undefined, kds: useKds,
      ...(runtime ? { runtime } : {}), ...(hostData ? { hostData } : {}) });
    return { ok: v.gateOpen === true && v.verdict === 'attested', format: doc?.format || 'sev-snp-guest-domain', measurement: v.measurement, reason: v.reasons?.at(-1), verdict: v.verdict };
  };
}

// An Enclave Shield guest (a VBS-isolated Hyper-V partition on a Windows host). Its evidence chains to the HOST, not to
// a CPU vendor, and the host is not excluded: a pass proves the host's measured boot (a genuine TPM, over our nonce) and
// the partition's image, signed under the VSM identity key from that same verified boot, never confidentiality from the
// host. So it is opt-in (--shield) and reported as limited. The app and image expectations are the relay's statement
// (derived from the deployment's catalog entry), the same trust verifier/web/shield-app.mjs places in them.
export const SHIELD_FORMAT = 'hyperv-partition-domain/v1';
const HEX64 = /^[0-9a-f]{64}$/;
// launch: a whole-VM app's Enclave Shield launch identities ([{bootDigest, guestSvn, identity?}], the caller's own, as its
// catalog version lists them): with it a whole-VM document (network/shield-vm-app.mjs) is judged against them and this
// deployment, under the IDKS of the same verified host session.
export const SHIELD_VM_FORMAT = 'shield-vm-v1';
export function shieldVerifier({ apiBase = 'https://api.enclave.host', name, deployment, launch = null, fetchImpl = globalThis.fetch, log = () => {}, hostTtlMs = 10 * 60 * 1000 } = {}) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name || '')) throw new Error('a Shield guest needs its host name (--shield-host)');
  if (!/^0x[0-9a-f]{64}$/.test(deployment || '')) throw new Error('a Shield guest needs its deployment id');
  const deps = { fetchImpl, randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)), now: () => new Date() };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let host = null, exp = null;
  async function hostSession() {
    if (host && Date.now() - host.at < hostTtlMs) return host;
    const { verifyShieldHostSessionWith } = await import('../verifier/web/shield-host.mjs');
    const r = await verifyShieldHostSessionWith(deps, { apiBase, name });
    if (r.verdict.status !== 'limited' || !r.session) throw new Error(`attestation refused: Shield host ${name}: ${r.verdict.summary}`);
    log(`Shield host ${name}: TPM session verified over our nonce (limited: ${r.verdict.omissions.join(', ')})`);
    return (host = { ...r.session, omissions: r.verdict.omissions, at: Date.now() });
  }
  // guest reports are rate-limited on the host: a busy answer is waited out a bounded number of times
  async function expectations() {
    if (exp) return exp;
    const { SHIELD_APP_PATH } = await import('../verifier/web/shield-app.mjs');
    for (let i = 0; ; i++) {
      const nonce = Buffer.from(deps.randomBytes(32)).toString('hex');
      const r = await fetchImpl(`${apiBase}${SHIELD_APP_PATH(name, deployment, nonce)}`, { headers: { accept: 'application/json' }, redirect: 'error' });
      const a = await r.json().catch(() => null);
      if (r.status === 503 && a?.error === 'busy' && i < 4) { const s = Math.min(Number(a.retryAfter) || 20, 60); log(`Shield expectations: host busy, retrying in ${s}s`); await sleep(s * 1000); continue; }
      if (r.status !== 200 || !a) throw new Error(`attestation refused: Shield expectations: HTTP ${r.status} ${a?.message || a?.error || ''}`.trim());
      if (a.mode !== 'hv-node' || String(a.deployment).toLowerCase() !== deployment) throw new Error('attestation refused: the relay answered for another host or deployment');
      const { expected: e, policy: p } = a;
      if (!HEX64.test(e?.appSha256 || '') || !HEX64.test(e?.runtimeId || '') || !Array.isArray(p?.measurements) || !p.measurements.length || !p.measurements.every((m) => HEX64.test(m)))
        throw new Error('attestation refused: the relay stated no usable app expectation or image list');
      // a per-image floor (newer relays) is enforced, conservatively, as the floor for every admitted image
      const pins = Array.isArray(p.imageIdentities) ? p.imageIdentities.map(({ measurement, identity }) => ({ measurement, identity })) : undefined;
      const floor = Math.max(Number.isSafeInteger(p.minimumGuestSvn) ? p.minimumGuestSvn : 0, ...(p.imageIdentities || []).map((x) => (Number.isSafeInteger(x.minimumGuestSvn) ? x.minimumGuestSvn : 0)));
      return (exp = { appSha256: e.appSha256, runtimeId: e.runtimeId, policy: { allowedMeasurements: p.measurements, minimumGuestSvn: floor, imageIdentities: pins, platforms: p.platforms } });
    }
  }
  return async (doc, spki, nonce) => {
    if (doc?.format === SHIELD_VM_FORMAT) {
      if (!launch) return { ok: false, format: SHIELD_VM_FORMAT, reason: 'a whole-VM Shield guest needs its expected launch identity (--expect-shield DIGEST:SVN)' };
      const h = await hostSession();
      if (!h.idks) return { ok: false, format: SHIELD_VM_FORMAT, reason: 'authenticated boot log contains no IDKS' };
      const [vm, snpVm, { rsaKeyFromModulus }] = await Promise.all([import('../network/shield-vm-app.mjs'), import('../network/snp-vm-app.mjs'), import('../relay/vbs-verify.mjs')]);
      const expected = { measurements: [], shield: launch }; expected.runtimeId = snpVm.wholeVmRuntimeId(expected);
      const r = vm.judgeShieldVmReport(doc, Buffer.from(spki), Buffer.from(nonce), { deploymentId: deployment, expected, idksPublicKey: rsaKeyFromModulus(Buffer.from(h.idks.modulus), Buffer.from(h.idks.exponent)) });
      return { ok: r.ok, format: SHIELD_VM_FORMAT, measurement: r.measurement, reason: r.reason, limited: true, omissions: [...h.omissions] };
    }
    const h = await hostSession(), e = await expectations();
    const { verifyShieldAppEvidenceWeb } = await import('../verifier/web/shield-app.mjs');
    const v = await verifyShieldAppEvidenceWeb({ doc, handshakeSpki: spki, nonce, expectedAppSha256: e.appSha256, expectedRuntimeId: e.runtimeId, idks: h.idks, boot: h.boot }, e.policy);
    return { ok: v.ok === true, format: SHIELD_FORMAT, measurement: v.measurement, reason: v.reason, limited: true,
      omissions: [...h.omissions, 'app-expectation-relay-derived', 'image-list-operator-stated'] };
  };
}

// One verifier per evidence format; a format nobody asked to accept is refused with what would accept it.
export function composeVerifier({ snp = null, shield = null, linuxHost = null }) {
  return async (doc, spki, nonce) => {
    // a Linux Shield host's guest (cli/linuxhost-local.mjs): host-attested, the host is not excluded
    if (doc?.format === 'linux-host-guest-domain-v1') return linuxHost ? linuxHost(doc, spki, nonce)
      : { ok: false, format: doc.format, reason: 'this is a Linux Shield host\'s guest: judged only against that host\'s verified attach (enclave local connect on its owner\'s system)' };
    if (doc?.format === SHIELD_FORMAT || doc?.format === SHIELD_VM_FORMAT) return shield ? shield(doc, spki, nonce)
      : { ok: false, format: doc.format, reason: 'this is an Enclave Shield (Hyper-V) guest: host-attested, the host is not excluded; pass --shield to accept that' };
    return snp ? snp(doc, spki, nonce) : { ok: false, format: doc?.format, reason: 'an SEV-SNP guest needs its expected launch measurement (--expect)' };
  };
}
