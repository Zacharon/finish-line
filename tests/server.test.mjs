// The browser adapter and the command line must share one core, one set of rules and one state file.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.mjs';
import { runScan, openTarget, resolveRepo, readCache, markCopies, fetchRepo } from '../src/core.mjs';
import { describeReceipt } from '../src/brief.mjs';
import { tempDir, makeRepo, write, testConfig, cleanup } from './helpers.mjs';

const CLI = fileURLToPath(new URL('../finishline.mjs', import.meta.url));
let root, cfg, app, base, configPath;
// The synchronous CLI assertions pause this server's event loop between requests.
const call = (path, { method = 'GET', body, headers = {}, token = app.token } = {}) => fetch(base + path, {
  method,
  headers: {
    connection: 'close',
    ...(token ? { 'x-finishline-token': token } : {}),
    ...(body ? { 'content-type': 'application/json' } : {}),
    ...headers,
  },
  body: body ? JSON.stringify(body) : undefined,
});
const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], {
  encoding: 'utf8', env: { ...process.env, FINISHLINE_CONFIG: configPath, FINISHLINE_DATA: cfg.dataDir },
});

before(async () => {
  root = tempDir('srv-');
  mkdirSync(join(root, 'area'), { recursive: true });
  makeRepo(join(root, 'area'), 'alpha', { remote: true });
  const beta = makeRepo(join(root, 'area'), 'beta');
  write(beta, 'draft.txt', 'draft\n');
  makeRepo(join(root, 'area', 'evidence'), 'copy-1');
  cfg = testConfig(root, { copies: ['**/evidence/**'] });
  configPath = join(root, 'finishline.config.json');
  writeFileSync(configPath, JSON.stringify({ root: '.', maxDepth: 4, skipDirs: ['.remotes', '.git', 'node_modules'], copies: ['**/evidence/**'] }));
  await runScan(cfg);
  app = createApp(cfg);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => { app.server.close(); cleanup(); });

test('the page is served with its token and a strict content policy', async () => {
  const res = await call('/', { token: null });
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.ok(html.includes(`content="${app.token}"`));
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(res.headers.get('access-control-allow-origin'), null, 'no cross-origin access is ever granted');
  for (const path of ['/ui/app.js', '/ui/style.css', '/shared/brief.mjs', '/ui/favicon.svg']) {
    assert.equal((await call(path, { token: null })).status, 200, path);
  }
  assert.equal((await call('/ui/../finishline.config.json', { token: null })).status, 404);
  assert.equal((await call('/src/store.mjs', { token: null })).status, 404);
});

test('requests without the page token, with a foreign Host or a foreign Origin are refused', async () => {
  assert.equal((await call('/api/view', { token: null })).status, 401);
  assert.equal((await call('/api/view', { token: 'wrong' })).status, 401);
  // fetch() will not send a forged Host header, so this one goes over a raw request.
  const forged = await new Promise((resolve, reject) => {
    const req = request(`${base}/api/view`, { headers: { host: 'evil.example', 'x-finishline-token': app.token } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(forged, 403, 'a DNS-rebinding page reaches the server under its own hostname and is refused');
  const cross = await call('/api/triage', { method: 'POST', body: { commands: [] }, headers: { origin: 'https://evil.example' } });
  assert.equal(cross.status, 403);
  const form = await fetch(base + '/api/triage', { method: 'POST', headers: { 'x-finishline-token': app.token, 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(form.status, 415);
  for (const raw of ['null', '[]', '"text"', '{broken']) {
    const res = await fetch(base + '/api/triage', { method: 'POST', headers: { 'x-finishline-token': app.token, 'content-type': 'application/json' }, body: raw });
    assert.equal(res.status, 400, `a body of ${raw} is refused cleanly`);
  }
  assert.deepEqual(Object.keys(await (await call('/api/ping', { token: null })).json()).sort(), ['app', 'version'], 'the open endpoint says nothing about the PC');
  assert.equal((await (await call('/api/ping', { token: null })).json()).app, 'finish-line');
});

test('the view reports the same facts the scan found, and keeps evidence copies out of the totals', async () => {
  const view = await (await call('/api/view')).json();
  assert.deepEqual(view.repos.map(r => r.id), ['area/alpha', 'area/beta', 'area/evidence/copy-1']);
  assert.equal(view.repos[2].copy, true);
  assert.equal(view.copies, 1);
  assert.deepEqual([view.totals.repos, view.totals.unsaved, view.totals.done], [2, 1, 1]);
});

test('a change made in the browser is what the command line sees, and the reverse', async () => {
  const park = await (await call('/api/triage', { method: 'POST', body: { commands: [{ op: 'triage.set', repoId: 'area/beta', value: 'parked', expectedRev: 0 }] } })).json();
  assert.equal(park.ok, true);
  assert.equal(park.results[0].receipt.actor, 'browser');
  const fromCli = JSON.parse(cli('show', 'beta', '--json'));
  assert.equal(fromCli.triage.triage, 'parked');
  assert.equal(fromCli.triage.parked, true, 'parked in the exact state the scan saw');
  assert.equal(fromCli.triage.parkedFingerprint, fromCli.repo.fingerprint, 'the fingerprint came from the scan, not the caller');
  assert.doesNotMatch(cli('brief'), /area\/beta/);
  assert.match(cli('brief', '--all'), /area\/beta/);
  assert.ok(JSON.parse(cli('brief', '--all', '--json')).repos.some(repo => repo.id === 'area/beta'));

  assert.match(cli('note', 'alpha', 'ship on friday', '--label', 'planning-agent'), /Note saved on area\/alpha/);
  const view = await (await call('/api/view')).json();
  assert.equal(view.triage['area/alpha'].note, 'ship on friday');
  assert.equal(view.totals.parked, 1);
  const receipts = (await (await call('/api/receipts')).json()).receipts;
  assert.deepEqual(receipts.map(r => [r.actor, r.label, r.op, r.target]), [
    ['cli', 'planning-agent', 'note.set', 'area/alpha'],
    ['browser', null, 'triage.set', 'area/beta'],
  ]);
});

test('both interfaces apply the same validation', async () => {
  const bad = await (await call('/api/triage', { method: 'POST', body: { commands: [{ op: 'triage.set', repoId: 'area/nope', value: 'focus' }] } })).json();
  assert.equal(bad.results[0].error.code, 'unknown-repo');
  assert.throws(() => cli('focus', 'nope'), /No repo matches "nope"/);
  const stale = await (await call('/api/triage', { method: 'POST', body: { commands: [{ op: 'note.set', repoId: 'area/alpha', text: 'old page', expectedRev: 0 }] } })).json();
  assert.equal(stale.results[0].error.code, 'conflict');
  assert.throws(() => cli('note', 'alpha', 'old terminal', '--if-rev', '0'), /changed somewhere else/);
  assert.equal((await (await call('/api/view')).json()).triage['area/alpha'].note, 'ship on friday');
});

test('the brief gives an agent the unfinished repos without the file lists', () => {
  const brief = JSON.parse(cli('brief', '--json', '--all'));
  assert.deepEqual(brief.repos.map(r => [r.id, r.stage, r.triage]), [['area/beta', 'unsaved', 'parked']]);
  assert.match(brief.repos[0].lines[0], /^1 changed file not in any commit/);
  assert.equal(JSON.parse(cli('brief', '--json')).repos.length, 0, 'parked repos stay out unless asked for');
  assert.match(cli('prompt', 'beta'), /Do not push, merge, delete branches or remove worktrees without my go-ahead\./);
});

test('opening a folder only ever uses a path the scan found', async () => {
  const unknown = await call('/api/open', { method: 'POST', body: { id: 'area/nope', target: 'folder' } });
  assert.equal(unknown.status, 400);
  const badTarget = await call('/api/open', { method: 'POST', body: { id: 'area/alpha', target: 'format-disk', path: 'C:/Windows' } });
  assert.equal((await badTarget.json()).error.code, 'invalid');
  const spawned = [];
  const spawnImpl = (cmd, args, opts) => { spawned.push({ cmd, args, cwd: opts.cwd }); return { unref() {}, on() {} }; };
  for (const target of ['folder', 'editor', 'terminal']) {
    assert.equal(openTarget(cfg, { id: 'area/alpha', target, path: 'C:/Windows' }, { spawnImpl }).ok, true, target);
  }
  const everything = JSON.stringify(spawned);
  assert.ok(everything.includes('alpha'));
  assert.ok(!everything.includes('Windows'), 'a path supplied by the caller is ignored');
  assert.equal(openTarget(cfg, { id: 'area/alpha', checkout: 9, target: 'folder' }, { spawnImpl }).ok, false);
});

test('a fetch is the one action that touches a remote, and it leaves a receipt either way', async () => {
  const ok = await (await call('/api/fetch', { method: 'POST', body: { id: 'area/alpha' } })).json();
  assert.equal(ok.ok, true);
  assert.equal(ok.repo.id, 'area/alpha');
  assert.ok(Date.now() - ok.repo.lastFetchAt < 60000, 'the re-check after the fetch sees it');
  const none = await call('/api/fetch', { method: 'POST', body: { id: 'area/beta' } });
  assert.equal(none.status, 400);
  assert.equal((await none.json()).error.code, 'no-remote');
  const failed = await fetchRepo(cfg, 'area/alpha', {
    actor: 'cli', label: 'nightly', execImpl: (cmd, args, opts, cb) => cb(Object.assign(new Error('x'), { code: 128 }), '', 'fatal: unable to access remote\n'),
  });
  assert.deepEqual([failed.ok, failed.error.code, failed.error.message], [false, 'fetch-failed', 'unable to access remote']);
  const receipts = (await (await call('/api/receipts')).json()).receipts.filter(r => r.op === 'repo.fetch');
  assert.deepEqual(receipts.map(r => [r.actor, r.label, r.outcome]), [['cli', 'nightly', 'failed'], ['browser', null, 'committed']]);
  assert.equal(describeReceipt(receipts[0]), 'tried to fetch and failed: unable to access remote');
  assert.equal(describeReceipt(receipts[1]), 'fetched from the remote');
  const others = (await (await call('/api/receipts')).json()).receipts.filter(r => r.op !== 'repo.fetch');
  assert.deepEqual(others.map(describeReceipt), ['set the note to "ship on friday"', 'parked it']);
});

test('repo names resolve the way a person types them', () => {
  const scan = markCopies(cfg, readCache(cfg));
  assert.equal(resolveRepo(scan, 'alpha').repo.id, 'area/alpha');
  assert.equal(resolveRepo(scan, 'AREA\\BETA').repo.id, 'area/beta');
  assert.equal(resolveRepo(scan, 'copy-1').repo.id, 'area/evidence/copy-1');
  assert.match(resolveRepo(scan, 'area').error, /matches more than one repo/);
  assert.match(resolveRepo(scan, '').error, /Name a repo/);
});

test('a re-check streams progress and ends with a fresh result', async () => {
  const res = await call('/api/scan', { method: 'POST', body: {} });
  const lines = (await res.text()).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.at(-1).type, 'done');
  assert.ok(lines.some(l => l.type === 'progress' && l.total === 3 && l.done === 3));
  const view = await (await call('/api/view')).json();
  assert.ok(Date.now() - view.scannedAt < 60000);
  assert.equal(view.triage['area/beta'].parked, true, 'triage survives a re-check');
});
