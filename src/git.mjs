// Read-only git access and the parsers for what git prints.
//
// Nothing here changes a repository. Every command runs with --no-optional-locks so even the
// index refresh that `git status` normally performs is skipped, and the one command that has to
// compute new objects (merge-tree, used to spot squash-merged branches) is pointed at a throwaway
// object directory instead of the repo's own.
import { execFile } from 'node:child_process';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const SEP = '\x1f';

/** A small promise pool so 178 checkouts do not spawn 500 git processes at once. */
export function createPool(limit) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= limit || waiting.length === 0) return;
    active++;
    const { fn, resolve: res, reject } = waiting.shift();
    fn().then(res, reject).finally(() => { active--; next(); });
  };
  return fn => new Promise((res, reject) => { waiting.push({ fn, resolve: res, reject }); next(); });
}

export function makeGit({ pool = createPool(10), timeoutMs = 30000 } = {}) {
  return function git(cwd, args, opts = {}) {
    return pool(() => new Promise(done => {
      execFile('git',
        // fsmonitor would start a helper program; renormalize would run filters during the merge check.
        ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'merge.renormalize=false', ...args],
        {
          cwd,
          timeout: opts.timeoutMs ?? timeoutMs,
          windowsHide: true,
          maxBuffer: 48 * 1024 * 1024,
          encoding: 'utf8',
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', ...(opts.env || {}) },
        },
        (err, stdout, stderr) => {
          const timedOut = !!err && (err.killed || err.signal === 'SIGTERM');
          const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
          done({ ok: !err, code, stdout: stdout || '', stderr: stderr || '', timedOut, missing: err?.code === 'ENOENT' });
        });
    }));
  };
}

/** Turn a failed git call into something a person can act on. */
export function explainGitError(result, path) {
  const text = (result.stderr || '').trim();
  if (result.missing) return { code: 'no-git', message: 'git is not installed or not on PATH.' };
  if (result.timedOut) return { code: 'timeout', message: 'git took too long to answer here.' };
  if (/dubious ownership/i.test(text)) {
    return {
      code: 'not-owner',
      message: 'This folder was created by a different Windows account, so git refuses to read it.',
      fix: `git config --global --add safe.directory "${String(path).replaceAll('\\', '/')}"`,
    };
  }
  if (/not a git repository/i.test(text)) {
    return { code: 'broken', message: 'The folder points at a git directory that no longer exists.' };
  }
  const first = text.split('\n').find(Boolean) || 'git returned an error.';
  return { code: 'git-error', message: first.replace(/^fatal:\s*/i, '').slice(0, 300) };
}

/**
 * Parse `git status --porcelain=v2 --branch --show-stash -z`.
 * Entries are NUL-terminated; a rename entry is followed by one extra NUL-terminated original path.
 */
export function parseStatus(output, { maxFiles = 60, onFile } = {}) {
  const out = {
    branch: null, detached: false, oid: null, initial: false, upstream: null, ahead: 0, behind: 0,
    stash: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0, files: [],
  };
  // Read a path only when something will use it: the caller, or the display preview.
  const wantsPath = () => {
    out.changed++;
    return Boolean(onFile) || out.files.length < maxFiles;
  };
  const report = (path, kind) => {
    const file = { path, kind };
    onFile?.(file);
    if (out.files.length < maxFiles) out.files.push(file);
  };

  let next = 0;
  while (next < output.length) {
    const start = next;
    const delimiter = output.indexOf('\0', start);
    const end = delimiter === -1 ? output.length : delimiter;
    next = end + 1;
    if (start === end) continue;

    const type = output[start];
    if (type === '#' && output[start + 1] === ' ') {
      const [, key, ...rest] = output.slice(start, end).split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') { out.initial = value === '(initial)'; out.oid = out.initial ? null : value; }
      else if (key === 'branch.head') { out.detached = value === '(detached)'; out.branch = out.detached ? null : value; }
      else if (key === 'branch.upstream') out.upstream = value;
      else if (key === 'branch.ab') {
        const m = /\+(\d+) -(\d+)/.exec(value);
        if (m) { out.ahead = Number(m[1]); out.behind = Number(m[2]); }
      } else if (key === 'stash') out.stash = Number(value) || 0;
    } else if (type === '?') {
      out.untracked++;
      if (wantsPath()) report(output.slice(start + 2, end), 'untracked');
    } else if (type === '1' || type === '2') {
      const staged = start + 2 >= end || output[start + 2] !== '.';
      const unstaged = start + 3 >= end || output[start + 3] !== '.';
      if (staged) out.staged++;
      if (unstaged) out.unstaged++;
      if (wantsPath()) {
        // The rename score adds a field before the destination path.
        const fieldsBeforePath = type === '1' ? 8 : 9;
        report(splitAfter(output.slice(start, end), fieldsBeforePath), staged && !unstaged ? 'staged' : 'modified');
      }
      if (type === '2') {
        // A rename source is a path, even when its first characters look like a status record.
        const sourceEnd = output.indexOf('\0', next);
        next = sourceEnd === -1 ? output.length : sourceEnd + 1;
      }
    } else if (type === 'u') {
      out.conflicted++;
      if (wantsPath()) report(splitAfter(output.slice(start, end), 10), 'conflict');
    }
  }
  return out;
}

function splitAfter(text, fields) {
  let idx = 0;
  for (let n = 0; n < fields; n++) {
    idx = text.indexOf(' ', idx);
    if (idx === -1) return text;
    idx++;
  }
  return text.slice(idx);
}

export const REF_FORMAT_FIELDS = ['refname', 'objectname', 'upstream:short', 'upstream:track,nobracket',
  'committerdate:unix', 'worktreepath', 'tree'];

export function refFormat(base) {
  const fields = [...REF_FORMAT_FIELDS, base ? `ahead-behind:${base}` : 'objecttype', 'subject'];
  return fields.map(f => `%(${f})`).join('%1f');
}

/** Parse the for-each-ref output produced with refFormat(). */
export function parseRefs(output, hasBase) {
  const refs = [];
  for (const line of output.split('\n')) {
    if (!line) continue;
    const p = line.split(SEP);
    if (p.length < 9) continue;
    const [refname, oid, upstream, track, date, worktreePath, tree, ab, ...subject] = p;
    const ref = {
      refname, oid, upstream: upstream || null, tipAt: Number(date) * 1000 || null,
      worktreePath: worktreePath ? worktreePath.replaceAll('\\', '/') : null, tree,
      subject: subject.join(SEP), gone: track === 'gone', ahead: 0, behind: 0, baseAhead: null, baseBehind: null,
    };
    const a = /ahead (\d+)/.exec(track); if (a) ref.ahead = Number(a[1]);
    const b = /behind (\d+)/.exec(track); if (b) ref.behind = Number(b[1]);
    if (hasBase) {
      const m = /^(\d+) (\d+)$/.exec(ab);
      if (m) { ref.baseAhead = Number(m[1]); ref.baseBehind = Number(m[2]); }
    }
    refs.push(ref);
  }
  return refs;
}

/** Parse `git log --source --format=%H%x1f%S%x1f%ct`: commits that exist on no remote. */
export function parseUnpushed(output) {
  const tips = new Map(); // source ref -> { count, newestAt }
  const oids = new Set();
  let total = 0;
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [oid, source, ct] = line.split(SEP);
    total++;
    oids.add(oid);
    const key = (source || '').replace(/^refs\/heads\//, '');
    const entry = tips.get(key) || { count: 0, newestAt: 0 };
    entry.count++;
    entry.newestAt = Math.max(entry.newestAt, Number(ct) * 1000 || 0);
    tips.set(key, entry);
  }
  return { total, oids, bySource: tips };
}

/** Read remotes straight from .git/config. Credentials embedded in a URL are never kept. */
export function parseRemotes(configText) {
  const remotes = [];
  let current = null;
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim();
    const section = /^\[(\w+)(?:\s+"(.*)")?\]$/.exec(line);
    if (section) {
      current = section[1].toLowerCase() === 'remote' ? { name: section[2], url: null } : null;
      if (current) remotes.push(current);
      continue;
    }
    if (!current) continue;
    const kv = /^url\s*=\s*(.+)$/i.exec(line);
    if (kv && !current.url) current.url = kv[1].trim();
  }
  return remotes.filter(r => r.url).map(r => ({ name: r.name, ...describeRemote(r.url) }));
}

export function describeRemote(url) {
  let host = null, owner = null, repo = null;
  const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/)([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url);
  if (scp && !/^[a-z]:$/i.test(scp[1]) && !url.includes('://')) {
    [, host, owner, repo] = scp;
  } else {
    try {
      const u = new URL(url);
      host = u.hostname || null;
      const parts = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '').split('/');
      if (parts.length >= 2) { owner = parts.slice(0, -1).join('/'); repo = parts.at(-1); }
    } catch { /* a local path or something unusual: leave it described only as "other" */ }
  }
  const isGithub = host === 'github.com' && owner && repo;
  const safe = v => (v && /^[\w.-]+$/.test(v) ? v : null);
  return {
    host,
    owner: isGithub ? safe(owner) : null,
    repo: isGithub ? safe(repo) : null,
    web: isGithub && safe(owner) && safe(repo) ? `https://github.com/${owner}/${repo}` : null,
    // Only the host is shown for non-GitHub remotes; the full URL may carry a token.
    label: isGithub ? `${owner}/${repo}` : (host || 'local path'),
  };
}

/** Which remote branch counts as "done"? Read from files so it costs no git process. */
export function findBase(gitDir, remotes) {
  const names = remotes.map(r => r.name);
  const order = ['upstream', 'origin', ...names].filter((n, i, a) => names.includes(n) && a.indexOf(n) === i);
  let packed = null;
  const hasRef = ref => {
    if (existsSync(join(gitDir, ref))) return true;
    if (packed === null) {
      try { packed = readFileSync(join(gitDir, 'packed-refs'), 'utf8'); } catch { packed = ''; }
    }
    return packed.includes(` ${ref}\n`) || packed.endsWith(` ${ref}`);
  };
  for (const remote of order) {
    try {
      const head = readFileSync(join(gitDir, 'refs', 'remotes', remote, 'HEAD'), 'utf8').trim();
      const m = /^ref: refs\/remotes\/(.+)$/.exec(head);
      if (m && hasRef(`refs/remotes/${m[1]}`)) return m[1];
    } catch { /* no symbolic HEAD for this remote */ }
    for (const branch of ['main', 'master', 'trunk', 'develop']) {
      if (hasRef(`refs/remotes/${remote}/${branch}`)) return `${remote}/${branch}`;
    }
  }
  return null;
}

/** Linked worktrees registered in a repo: [{ name, path, exists }]. */
export function listLinkedWorktrees(gitDir) {
  const dir = join(gitDir, 'worktrees');
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    try {
      const pointer = readFileSync(join(dir, name, 'gitdir'), 'utf8').trim();
      const path = resolve(pointer, '..').replaceAll('\\', '/');
      out.push({ name, path, exists: existsSync(path) });
    } catch { /* half-removed registration */ }
  }
  return out;
}

/** What a `.git` *file* points at: a linked worktree, a submodule, or a separate git dir. */
export function readGitPointer(dotGitFile) {
  let text;
  try { text = readFileSync(dotGitFile, 'utf8'); } catch { return null; }
  const m = /^gitdir:\s*(.+)$/m.exec(text);
  if (!m) return null;
  const gitdir = resolve(dotGitFile, '..', m[1].trim()).replaceAll('\\', '/');
  const wt = /^(.*)\/\.git\/worktrees\/[^/]+$/.exec(gitdir);
  if (wt) return { kind: 'worktree', gitdir, main: wt[1] };
  if (/\/\.git\/modules\//.test(gitdir)) return { kind: 'submodule', gitdir };
  return { kind: 'separate', gitdir };
}

/** An unfinished merge, rebase or cherry-pick leaves a marker in the git dir. */
export function operationInProgress(gitDir) {
  if (existsSync(join(gitDir, 'MERGE_HEAD'))) return 'merge';
  if (existsSync(join(gitDir, 'rebase-merge')) || existsSync(join(gitDir, 'rebase-apply'))) return 'rebase';
  if (existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
  if (existsSync(join(gitDir, 'BISECT_LOG'))) return 'bisect';
  return null;
}

// Share the concurrency limit across linked checkouts. Read metadata only.
const statPool = createPool(40);

/** Visit every reported change, even when its path isn't in the display preview. */
export async function newestChange(root, files, batchSize = 40, digest) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('Invalid batch size');
  let newest = null;
  const ordered = [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (let i = 0; i < ordered.length; i += batchSize) {
    const batch = ordered.slice(i, i + batchSize);
    const stats = await Promise.all(batch.map(f => statPool(async () => {
      try { return await lstat(join(root, f.path)); }
      catch (error) { return { error: error.code || 'unknown' }; }
    })));
    // Hash in path order, independent of the order in which the reads finished.
    stats.forEach((s, j) => {
      const { path, kind } = batch[j];
      digest?.update(JSON.stringify([path, kind, s.mtimeMs, s.size, s.error]));
      if (!s.error) newest = newest === null ? s.mtimeMs : Math.max(newest, s.mtimeMs);
    });
  }
  return newest === null ? null : Math.round(newest);
}

export function mtimeOrNull(path) {
  try { return Math.round(statSync(path).mtimeMs); } catch { return null; }
}
