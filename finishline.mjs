#!/usr/bin/env node
// Command-line adapter. Everything here calls src/core.mjs, the same functions the browser uses.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, VERSION } from './src/config.mjs';
import { view, runScan, readCache, resolveRepo, triage, receipts, fetchRepo, rescanRepo } from './src/core.mjs';
import { STAGE_LABEL, stageLines, agentPrompt, headline, age, plural, describeReceipt } from './src/brief.mjs';

const HELP = `Finish Line ${VERSION}: where your work actually stands, read from git.

  finishline                 Open the page (starts the local server if needed)
  finishline brief           What is unfinished, in a screenful        [--all] [--json] [--refresh]
  finishline scan            Check every repo again                    [--json]
  finishline show <repo>     Everything about one repo                 [--json]
  finishline prompt <repo>   A handoff you can paste to a coding agent
  finishline focus <repo>    Pin a repo to the top        (unfocus to undo)
  finishline park <repo>     Hide a repo until it changes (unpark to undo)
  finishline note <repo> "text"   Leave yourself a one-line note ("" clears it)
  finishline fetch <repo>    git fetch, then re-check that repo
  finishline receipts        What was changed, by whom                 [--json]
  finishline serve           Run the local server in this window       [--port N]
  finishline stop            Stop the local server

<repo> is a folder name, a path ending, or the full id shown by "brief".
Options for write commands: --label "who/why" (recorded, not checked), --if-rev N (refuse if changed since).
`;

const args = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('--')) {
    const takesValue = ['--port', '--label', '--if-rev', '--key'].includes(a);
    flags.set(a.slice(2), takesValue ? args[++i] : true);
  } else positional.push(a);
}
const command = positional.shift() || 'open';
const cfg = loadConfig();
const out = text => process.stdout.write(text + '\n');
const die = (message, code = 1) => { process.stderr.write(message + '\n'); process.exit(code); };
if (cfg.configError && command !== 'help') die(cfg.configError);

const serverInfo = () => {
  try { return JSON.parse(readFileSync(join(cfg.dataDir, 'server.json'), 'utf8')); } catch { return null; }
};
async function ping(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(900) });
    const body = await res.json();
    return body.app === 'finish-line' ? body : null;
  } catch { return null; }
}
function openBrowser(url) {
  const [cmd, cmdArgs] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' }).unref();
}

async function ensureCache(refresh) {
  let scan = readCache(cfg);
  if (refresh || !scan.scannedAt) {
    process.stderr.write('Checking every repo');
    let last = 0;
    scan = await runScan(cfg, ev => {
      if (ev.type === 'repo' && ev.done - last >= 8) { last = ev.done; process.stderr.write('.'); }
    });
    process.stderr.write(` done in ${(scan.durationMs / 1000).toFixed(1)}s\n`);
  }
  return scan;
}

function need(scan, query) {
  const found = resolveRepo(scan, query);
  if (found.error) die(found.error, 2);
  return found.repo;
}

function printBrief(v, all) {
  const now = Date.now();
  out(`Finish Line · ${v.root} · checked ${age(v.scannedAt, now)}`);
  out(headline(v.totals, now));
  const visible = v.repos.filter(r => !r.copy && (all || !v.triage[r.id]?.parked));
  const rank = r => (v.triage[r.id]?.triage === 'focus' ? 0 : 1);
  for (const stage of ['unreadable', 'unsaved', 'local', 'pushed']) {
    const rows = visible.filter(r => r.summary.stage === stage)
      .sort((a, b) => rank(a) - rank(b) || (b.summary.activityAt || 0) - (a.summary.activityAt || 0));
    if (rows.length === 0) continue;
    out(`\n${STAGE_LABEL[stage].toUpperCase()} (${rows.length})`);
    for (const r of rows.slice(0, all ? rows.length : 12)) {
      const t = v.triage[r.id];
      const marks = `${t?.triage === 'focus' ? '* ' : '  '}`;
      const lines = stageLines(r, now);
      out(`${marks}${r.id}${t?.changedSinceParked ? '  (changed since you parked it)' : ''}`);
      for (const l of lines) out(`      ${l.text}`);
      if (t?.note) out(`      note: ${t.note}`);
    }
    if (!all && rows.length > 12) out(`    … ${rows.length - 12} more (use --all)`);
  }
  const tail = [];
  if (v.totals.done) tail.push(`${v.totals.done} across the line`);
  if (v.totals.parked) tail.push(`${v.totals.parked} parked`);
  if (v.copies) tail.push(`${plural(v.copies, 'evidence copy', 'evidence copies')} not counted`);
  if (tail.length) out(`\n${tail.join(' · ')}`);
}

function printRepo(v, repo) {
  const now = Date.now();
  const t = v.triage[repo.id];
  out(`${repo.id}  [${STAGE_LABEL[repo.summary.stage]}]${t?.triage ? `  (${t.triage})` : ''}`);
  out(`  ${repo.path}`);
  out(`  ${repo.remotes.length ? repo.remotes.map(r => `${r.name}: ${r.label}`).join(' · ') : 'no remote'}${repo.base ? ` · done means merged into ${repo.base}` : ''}`);
  if (repo.lastFetchAt) out(`  last fetched ${age(repo.lastFetchAt, now)}`);
  for (const l of stageLines(repo, now)) out(`  - ${l.text}`);
  if (repo.summary.behind) out(`  - main checkout is ${plural(repo.summary.behind.by, 'commit')} behind ${repo.summary.behind.of}`);
  if (repo.summary.landed) out(`  - ${plural(repo.summary.landed, 'local branch', 'local branches')} already contained in ${repo.base} (safe to delete)`);
  if (repo.summary.stashes) out(`  - ${plural(repo.summary.stashes, 'stash', 'stashes')}`);
  out('  checkouts:');
  for (const c of repo.checkouts) {
    const state = c.error ? `unreadable: ${c.error.message}` : c.changed ? `${plural(c.changed, 'changed file')}, touched ${age(c.newestChangeAt, now)}` : 'clean';
    out(`    ${c.rel}  (${c.branch || (c.detached ? 'detached' : '?')})  ${state}`);
  }
  if (repo.branches.length) {
    out('  branches with something to say:');
    for (const b of repo.branches) {
      const bits = [];
      if (b.landed === true) bits.push(`already in ${repo.base}`);
      else if (b.unpushedTip) bits.push(b.unpushedCount ? `${plural(b.unpushedCount, 'commit')} not on any remote` : 'tip not on any remote');
      else if (b.baseAhead > 0) bits.push(`pushed, ${plural(b.baseAhead, 'commit')} ahead of ${repo.base}`);
      if (b.gone) bits.push('its remote branch was deleted');
      if (b.behind) bits.push(`${b.behind} behind ${b.upstream}`);
      out(`    ${b.name}  ${bits.join('; ') || 'checked out'}  · ${age(b.tipAt, now)}`);
    }
  }
  if (t?.note) out(`  note: ${t.note}`);
  if (t) out(`  rev ${t.rev}`);
}

async function write(op, extra) {
  const scan = await ensureCache(false);
  const repo = need(scan, positional[0]);
  const ifRev = flags.has('if-rev') ? Number(flags.get('if-rev')) : undefined;
  const [result] = triage(cfg, [{ op, repoId: repo.id, expectedRev: ifRev, key: flags.get('key') || undefined, ...extra }],
    { actor: 'cli', label: flags.get('label') || null });
  if (flags.has('json')) { out(JSON.stringify(result, null, 2)); process.exit(result.ok ? 0 : 1); }
  if (!result.ok) die(`Not changed: ${result.error.message}`);
  return { repo, result };
}

const commands = {
  help: async () => out(HELP),
  async open() {
    const info = serverInfo();
    let live = info && await ping(info.port) ? info : null;
    if (!live) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve', '--no-open'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      for (let i = 0; i < 40 && !live; i++) {
        await new Promise(r => setTimeout(r, 200));
        const next = serverInfo();
        if (next && await ping(next.port)) live = next;
      }
      if (!live) die('The local server did not start. Run "finishline serve" to see why.');
    }
    const url = `http://127.0.0.1:${live.port}/`;
    openBrowser(url);
    out(`Finish Line is open at ${url}`);
  },
  async serve() {
    const { listen } = await import('./src/server.mjs');
    const port = flags.has('port') ? Number(flags.get('port')) : cfg.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) die('The port must be a whole number between 1 and 65535.', 2);
    let app;
    try {
      app = await listen(cfg, { port });
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      if (await ping(port)) die(`Finish Line is already running at http://127.0.0.1:${port}/`, 0);
      die(`Port ${port} is taken by another program. Set "port" in finishline.config.json or pass --port.`);
    }
    out(`Finish Line is running at ${app.url}  (Ctrl+C to stop)`);
    if (!flags.has('no-open')) openBrowser(app.url);
  },
  async stop() {
    const info = serverInfo();
    if (!info || !await ping(info.port)) return out('Finish Line is not running.');
    await fetch(`http://127.0.0.1:${info.port}/api/shutdown`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-finishline-token': info.token }, body: '{}',
    }).catch(() => {});
    out('Stopped.');
  },
  async scan() {
    const scan = await ensureCache(true);
    const v = view(cfg, scan);
    if (flags.has('json')) return out(JSON.stringify(v));
    printBrief(v, flags.has('all'));
  },
  async brief() {
    const v = view(cfg, await ensureCache(flags.has('refresh')));
    if (flags.has('json')) {
      // The compact agent view: totals plus one entry per unfinished repo, without file lists.
      const now = Date.now();
      return out(JSON.stringify({
        root: v.root, scannedAt: v.scannedAt, totals: v.totals, headline: headline(v.totals, now),
        repos: v.repos.filter(r => !r.copy && r.summary.stage !== 'done' && (flags.has('all') || !v.triage[r.id]?.parked)).map(r => ({
          id: r.id, path: r.path, stage: r.summary.stage, kind: r.kind, triage: v.triage[r.id]?.triage || null,
          note: v.triage[r.id]?.note || '', rev: v.triage[r.id]?.rev || 0,
          lines: stageLines(r, now).map(l => l.text), activityAt: r.summary.activityAt,
        })),
      }, null, 1));
    }
    printBrief(v, flags.has('all'));
  },
  async show() {
    const scan = await ensureCache(false);
    const repo = need(scan, positional[0]);
    const v = view(cfg, scan);
    if (flags.has('json')) return out(JSON.stringify({ repo, triage: v.triage[repo.id] || null }, null, 1));
    printRepo(v, repo);
  },
  async prompt() {
    const scan = await ensureCache(false);
    out(agentPrompt(need(scan, positional[0])));
  },
  async focus() { const { repo } = await write('triage.set', { value: 'focus' }); out(`Focused ${repo.id}.`); },
  async unfocus() { const { repo } = await write('triage.set', { value: 'none' }); out(`${repo.id} is no longer focused.`); },
  async park() { const { repo } = await write('triage.set', { value: 'parked' }); out(`Parked ${repo.id}. It comes back if anything in it changes.`); },
  async unpark() { const { repo } = await write('triage.set', { value: 'none' }); out(`Unparked ${repo.id}.`); },
  async note() {
    if (positional.length < 2) die('Usage: finishline note <repo> "text"', 2);
    const { repo, result } = await write('note.set', { text: positional.slice(1).join(' ') });
    out(result.entry.note ? `Note saved on ${repo.id}.` : `Note cleared on ${repo.id}.`);
  },
  async fetch() {
    const scan = await ensureCache(false);
    const repo = need(scan, positional[0]);
    const result = await fetchRepo(cfg, repo.id, { actor: 'cli', label: flags.get('label') || null });
    if (!result.ok) die(`Fetch failed: ${result.error.message}`);
    printRepo(view(cfg), result.repo);
  },
  async rescan() {
    const scan = await ensureCache(false);
    const repo = need(scan, positional[0]);
    printRepo(view(cfg), await rescanRepo(cfg, repo.id));
  },
  async receipts() {
    const list = receipts(cfg, 50);
    if (flags.has('json')) return out(JSON.stringify(list, null, 1));
    if (list.length === 0) return out('Nothing has been changed yet.');
    for (const r of list) out(`${new Date(r.at).toISOString().slice(0, 16).replace('T', ' ')}  ${r.actor}${r.label ? ` (${r.label})` : ''}  ${r.target}  ${describeReceipt(r)}`);
  },
};

if (flags.has('help') || command === '-h') { out(HELP); process.exit(0); }
if (flags.has('version')) { out(VERSION); process.exit(0); }
if (!commands[command]) die(`Unknown command "${command}".\n\n${HELP}`, 2);
if (!existsSync(cfg.root)) die(`The folder to check does not exist: ${cfg.root}\nSet "root" in ${cfg.configPath}.`);
commands[command]().catch(err => die(String(err?.stack || err)));
