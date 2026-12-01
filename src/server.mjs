// Browser adapter: a loopback-only HTTP server in front of the core.
//
// It can open folders and start a fetch, so it is locked down like something that matters:
// loopback only, the Host header must be ours (stops DNS rebinding), every API call carries a
// token that only our own page is given, and no CORS headers are ever sent.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { APP_DIR, VERSION } from './config.mjs';
import { view, runScan, rescanRepo, triage, receipts, openTarget, fetchRepo, readCache } from './core.mjs';

const STATIC = {
  '/ui/app.js': ['ui/app.js', 'text/javascript; charset=utf-8'],
  '/ui/style.css': ['ui/style.css', 'text/css; charset=utf-8'],
  '/ui/favicon.svg': ['ui/favicon.svg', 'image/svg+xml'],
  '/shared/brief.mjs': ['src/brief.mjs', 'text/javascript; charset=utf-8'],
};
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const MAX_BODY = 64 * 1024;

export function createApp(cfg, { token = randomBytes(24).toString('hex') } = {}) {
  let scanning = null;          // the in-flight scan, shared by everyone who asks during it
  let progress = { done: 0, total: 0 };
  const listeners = new Set();

  const startScan = () => {
    if (scanning) return scanning;
    progress = { done: 0, total: 0 };
    scanning = runScan(cfg, ev => {
      if (ev.type === 'start') progress = { done: 0, total: ev.total };
      if (ev.type === 'repo') progress = { done: ev.done, total: ev.total, last: ev.repo.id };
      for (const l of listeners) l({ type: 'progress', ...progress });
    }).finally(() => { scanning = null; });
    return scanning;
  };

  const send = (res, status, body, type = 'application/json; charset=utf-8') => {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
    res.end(data);
  };
  const fail = (res, status, code, message) => send(res, status, { ok: false, error: { code, message } });

  const readBody = req => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });

  const tokenOk = req => {
    const given = Buffer.from(String(req.headers['x-finishline-token'] || ''));
    const want = Buffer.from(token);
    return given.length === want.length && timingSafeEqual(given, want);
  };

  async function handle(req, res) {
    const port = req.socket.localPort;
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) return fail(res, 403, 'bad-host', 'Unexpected Host header.');
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const path = url.pathname;

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = readFileSync(join(APP_DIR, 'ui/index.html'), 'utf8').replace('__FL_TOKEN__', token);
      return send(res, 200, html, 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && STATIC[path]) {
      const [file, type] = STATIC[path];
      return send(res, 200, readFileSync(join(APP_DIR, file)), type);
    }
    if (req.method === 'GET' && path === '/api/ping') {
      // Answers without a token so the launcher can find a running copy; it says nothing about the PC.
      return send(res, 200, { app: 'finish-line', version: VERSION });
    }
    if (!path.startsWith('/api/')) return fail(res, 404, 'not-found', 'Nothing here.');

    if (!tokenOk(req)) return fail(res, 401, 'no-token', 'This request did not come from the Finish Line page.');
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
        return fail(res, 403, 'bad-origin', 'Cross-site requests are refused.');
      }
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        return fail(res, 415, 'bad-type', 'Send JSON.');
      }
    }

    if (req.method === 'GET' && path === '/api/view') {
      return send(res, 200, { ...view(cfg), scanning: scanning ? progress : null });
    }
    if (req.method === 'GET' && path === '/api/receipts') {
      return send(res, 200, { receipts: receipts(cfg, 100) });
    }
    if (req.method === 'POST' && path === '/api/scan') {
      // Streams one JSON line per progress step, then the final outcome.
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/x-ndjson; charset=utf-8' });
      const write = obj => res.write(JSON.stringify(obj) + '\n');
      listeners.add(write);
      const run = startScan();
      write({ type: 'progress', ...progress });
      try {
        const scan = await run;
        write({ type: 'done', scannedAt: scan.scannedAt, durationMs: scan.durationMs });
      } catch (err) {
        write({ type: 'error', message: String(err?.message || err) });
      } finally {
        listeners.delete(write);
        res.end();
      }
      return;
    }
    if (req.method !== 'POST') return fail(res, 404, 'not-found', 'Nothing here.');

    let body;
    try { body = await readBody(req); } catch (err) { return fail(res, err.status || 400, 'bad-body', 'The request body could not be read.'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'bad-body', 'Send a JSON object.');

    if (path === '/api/triage') {
      const commands = Array.isArray(body.commands) ? body.commands.slice(0, 500) : null;
      if (!commands) return fail(res, 400, 'invalid', 'commands must be a list.');
      try {
        const results = triage(cfg, commands, { actor: 'browser' });
        return send(res, 200, { ok: results.every(r => r.ok), results });
      } catch (err) {
        return fail(res, 503, 'busy', String(err.message));
      }
    }
    if (path === '/api/rescan') {
      const repo = await rescanRepo(cfg, String(body.id || ''));
      if (!repo) return fail(res, 404, 'unknown-repo', 'That repo was not found on disk.');
      return send(res, 200, { ok: true, repo });
    }
    if (path === '/api/open') {
      const result = openTarget(cfg, { id: String(body.id || ''), checkout: body.checkout, target: body.target });
      return send(res, result.ok ? 200 : 400, result);
    }
    if (path === '/api/fetch') {
      const result = await fetchRepo(cfg, String(body.id || ''), { actor: 'browser' });
      return send(res, result.ok ? 200 : 400, result);
    }
    if (path === '/api/shutdown') {
      send(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 50);
      return;
    }
    return fail(res, 404, 'not-found', 'Nothing here.');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(err => {
      if (!res.headersSent) fail(res, 500, 'server-error', String(err?.message || err).slice(0, 300));
      else res.end();
    });
  });
  return { server, token, startScan, hasCache: () => !!readCache(cfg).scannedAt };
}

/** Start listening on loopback and record where, so `finishline open` and `stop` can find us. */
export function listen(cfg, { port = cfg.port } = {}) {
  const app = createApp(cfg);
  return new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, '127.0.0.1', () => {
      const actual = app.server.address().port;
      mkdirSync(cfg.dataDir, { recursive: true });
      const info = join(cfg.dataDir, 'server.json');
      writeFileSync(info, JSON.stringify({ port: actual, pid: process.pid, token: app.token, startedAt: Date.now() }));
      const cleanup = () => { try { unlinkSync(info); } catch { /* already gone */ } };
      process.on('exit', cleanup);
      for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
      resolve({ ...app, port: actual, url: `http://127.0.0.1:${actual}/` });
    });
  });
}
