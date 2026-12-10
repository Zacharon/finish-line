// The application core. The browser adapter (server.mjs) and the command line (finishline.mjs)
// both call these functions and nothing else, so they share rules, validation and state.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { scanAll, scanOne, emptyScan } from './scan.mjs';
import { summarize } from './classify.mjs';
import { readState, applyCommands, recordReceipt, isParked, changedSinceParked } from './store.mjs';
import { readNotes } from './notes.mjs';
import { VERSION } from './config.mjs';

// Older snapshots can label local-only commit history as landed. Rebuild those from Git.
const CACHE_REVISION = 2;

const globToRegex = glob => new RegExp('^' + glob.split('**').map(part =>
  part.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '$', 'i');

/** Mark evidence and scratch clones so they do not crowd out real projects. */
export function markCopies(cfg, scan) {
  const patterns = (cfg.copies || []).map(globToRegex);
  for (const r of scan.repos) r.copy = patterns.some(p => p.test(r.id));
  return scan;
}

export function readCache(cfg) {
  try {
    const scan = JSON.parse(readFileSync(join(cfg.dataDir, 'cache.json'), 'utf8'));
    // A cache from another root or version would describe the wrong thing.
    if (scan.cacheRevision === CACHE_REVISION && scan.version === VERSION && scan.root === cfg.root) {
      return markCopies(cfg, scan);
    }
  } catch { /* no cache yet */ }
  return emptyScan(cfg);
}

function writeCache(cfg, scan) {
  mkdirSync(cfg.dataDir, { recursive: true });
  const tmp = join(cfg.dataDir, `cache.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ ...scan, cacheRevision: CACHE_REVISION }));
  renameSync(tmp, join(cfg.dataDir, 'cache.json'));
}

export async function runScan(cfg, onProgress) {
  const scan = markCopies(cfg, await scanAll(cfg, { onProgress }));
  writeCache(cfg, scan);
  return scan;
}

export async function rescanRepo(cfg, id) {
  const repo = await scanOne(cfg, id);
  if (!repo) return null;
  // Read the current snapshot after Git returns, so overlapping rechecks in this process merge
  // into the cache that exists when they finish. Keep the read and replacement synchronous.
  const scan = readCache(cfg);
  const i = scan.repos.findIndex(r => r.id === id);
  if (i === -1) scan.repos.push(repo); else scan.repos[i] = repo;
  markCopies(cfg, scan);
  if (scan.scannedAt) writeCache(cfg, scan);
  return repo;
}

/** Everything either interface needs to draw the current picture. */
export function view(cfg, scan = readCache(cfg)) {
  const state = readState(cfg.dataDir);
  const triage = {};
  for (const r of scan.repos) {
    const e = state.repos[r.id];
    if (!e) continue;
    triage[r.id] = {
      triage: e.triage || null, note: e.note || '', rev: e.rev || 0, parkedAt: e.parkedAt || null,
      parkedFingerprint: e.parkedFingerprint || null,
      parked: isParked(e, r), changedSinceParked: changedSinceParked(e, r),
    };
  }
  const counted = scan.repos.filter(r => !r.copy);
  return {
    app: 'finish-line', version: VERSION, root: cfg.root, configError: cfg.configError,
    scannedAt: scan.scannedAt, durationMs: scan.durationMs, staleMinutes: cfg.staleMinutes,
    repos: scan.repos, orphans: scan.orphans || [], myOwners: scan.myOwners || [], triage,
    totals: summarize(counted, triage),
    copies: scan.repos.length - counted.length,
    notes: readNotes(cfg),
  };
}

/** Find a repo from what a person would type: the full id, the name, or any unique ending. */
export function resolveRepo(scan, query) {
  const q = String(query || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  if (!q) return { error: 'Name a repo.' };
  const exact = scan.repos.filter(r => r.id.toLowerCase() === q || r.path.toLowerCase() === q);
  if (exact.length === 1) return { repo: exact[0] };
  const byName = scan.repos.filter(r => r.name.toLowerCase() === q || r.id.toLowerCase().endsWith('/' + q));
  if (byName.length === 1) return { repo: byName[0] };
  const loose = scan.repos.filter(r => r.id.toLowerCase().includes(q));
  if (loose.length === 1) return { repo: loose[0] };
  const candidates = (byName.length ? byName : loose).slice(0, 8).map(r => r.id);
  if (candidates.length === 0) return { error: `No repo matches "${query}". Run "finishline scan" if it is new.` };
  return { error: `"${query}" matches more than one repo:\n  ${candidates.join('\n  ')}` };
}

/** The one write path for triage, used by both interfaces. */
export function triage(cfg, commands, { actor, label } = {}) {
  const scan = readCache(cfg);
  const byId = new Map(scan.repos.map(r => [r.id, r]));
  const prepared = commands.map(c => {
    // The fingerprint always comes from the scan, never from the caller, so parking is always
    // "park the state Finish Line last saw".
    if (c?.op === 'triage.set' && c.value === 'parked') return { ...c, fingerprint: byId.get(c.repoId)?.fingerprint };
    return c;
  });
  return applyCommands(cfg.dataDir, prepared, { actor, label, knownIds: new Set(byId.keys()) });
}

export function receipts(cfg, limit = 50) {
  return readState(cfg.dataDir).receipts.slice(-limit).reverse();
}

// ---- Opening things on this PC -------------------------------------------------------------

const CMD_UNSAFE = /[&|<>^%"!\r\n]/;

/**
 * Open a checkout in the file manager, editor or a terminal. The path is looked up from the scan
 * by repo id and checkout index; a caller can never supply a path of its own.
 */
export function openTarget(cfg, { id, checkout = 0, target }, { spawnImpl = spawn } = {}) {
  const repo = readCache(cfg).repos.find(r => r.id === id);
  if (!repo) return { ok: false, error: { code: 'unknown-repo', message: 'That repo is not in the last check.' } };
  const co = repo.checkouts[Number(checkout) || 0];
  if (!co) return { ok: false, error: { code: 'invalid', message: 'That checkout does not exist.' } };
  if (!existsSync(co.path)) return { ok: false, error: { code: 'missing', message: 'That folder no longer exists. Check again to refresh.' } };
  const winPath = co.path.replaceAll('/', '\\');
  const win = process.platform === 'win32';
  const launch = (cmd, args, opts = {}) => {
    try {
      const child = spawnImpl(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false, ...opts });
      child.on?.('error', () => {});
      child.unref?.();
      return { ok: true, opened: target, path: co.path };
    } catch (err) {
      return { ok: false, error: { code: 'launch-failed', message: `Could not start ${cmd}: ${err.message}` } };
    }
  };
  if (target === 'folder') {
    if (win) return launch('explorer.exe', [winPath]);
    return launch(process.platform === 'darwin' ? 'open' : 'xdg-open', [co.path]);
  }
  if (target === 'terminal') {
    // The folder is passed as the working directory, so nothing in its name is ever parsed as a command.
    if (win) return launch('cmd.exe', ['/d', '/c', 'start', '', 'powershell.exe', '-NoLogo', '-NoExit'], { cwd: winPath });
    return launch(process.platform === 'darwin' ? 'open' : 'x-terminal-emulator', process.platform === 'darwin' ? ['-a', 'Terminal', co.path] : [], { cwd: co.path });
  }
  if (target === 'editor') {
    const editor = String(cfg.editorCommand || 'code');
    if (!/^[\w.-]+$/.test(editor)) return { ok: false, error: { code: 'invalid', message: 'editorCommand must be a plain command name.' } };
    if (win) {
      // Editors on Windows are usually .cmd shims, which need cmd.exe, which parses its arguments.
      if (CMD_UNSAFE.test(winPath)) {
        return { ok: false, error: { code: 'unsafe-path', message: 'This folder name has characters that cannot be passed to the editor safely. Open the folder instead.' } };
      }
      return launch('cmd.exe', ['/d', '/c', editor, winPath], { windowsHide: true });
    }
    return launch(editor, [co.path]);
  }
  return { ok: false, error: { code: 'invalid', message: 'target must be folder, editor or terminal.' } };
}

/** `git fetch` for one repo: the only command here that talks to the network or writes inside .git. */
export function fetchRepo(cfg, id, { actor = 'cli', label = null, execImpl = execFile } = {}) {
  const repo = readCache(cfg).repos.find(r => r.id === id);
  if (!repo) return Promise.resolve({ ok: false, error: { code: 'unknown-repo', message: 'That repo is not in the last check.' } });
  if (!repo.hasRemote) return Promise.resolve({ ok: false, error: { code: 'no-remote', message: 'This repo has no remote to fetch from.' } });
  return new Promise(done => {
    execImpl('git', ['fetch', '--all', '--quiet'], {
      cwd: repo.path, timeout: 90000, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    }, async (err, _out, stderr) => {
      if (err) {
        const text = String(stderr || err.message).split('\n').find(Boolean) || 'git fetch failed.';
        const message = text.replace(/^fatal:\s*/i, '').slice(0, 300);
        // A fetch that failed may still have updated some remotes; say so rather than guess.
        recordReceipt(cfg.dataDir, { actor, label, op: 'repo.fetch', target: id, outcome: 'failed', detail: message });
        done({ ok: false, error: { code: err.killed ? 'timeout' : 'fetch-failed', message } });
        return;
      }
      const receipt = recordReceipt(cfg.dataDir, { actor, label, op: 'repo.fetch', target: id, outcome: 'committed' });
      done({ ok: true, repo: await rescanRepo(cfg, id), receipt });
    });
  });
}
