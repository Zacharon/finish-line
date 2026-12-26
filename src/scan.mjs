// The scan: discover every checkout, ask git about each one, and classify the result.
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discover, relTo, pathKey, norm } from './discover.mjs';
import {
  makeGit, createPool, explainGitError, parseStatus, parseRefs, refFormat, parseUnpushed, parseRemotes,
  findBase, listLinkedWorktrees, operationInProgress, newestChange, mtimeOrNull,
} from './git.mjs';
import { classify, fingerprint } from './classify.mjs';
import { domainLabel, VERSION } from './config.mjs';

const MAX_BRANCHES = 60;
const MAX_LANDED_CHECKS = 16;
const UNPUSHED_CAP = 1000;

export async function scanAll(cfg, { onProgress = () => {}, git } = {}) {
  const started = Date.now();
  git ||= makeGit({ pool: createPool(cfg.gitConcurrency), timeoutMs: cfg.gitTimeoutMs });
  const scratch = mkdtempSync(join(tmpdir(), 'finishline-objects-'));
  try {
    const found = discover(cfg);
    const linkedByMain = new Map();
    for (const worktree of found.linked) {
      const main = pathKey(worktree.main);
      if (!linkedByMain.has(main)) linkedByMain.set(main, []);
      linkedByMain.get(main).push(worktree);
    }
    const total = found.repos.length;
    let done = 0;
    onProgress({ type: 'start', total });
    // Repos are worked a few at a time so small ones finish early and progress moves steadily,
    // instead of every repo queueing its first command and all of them finishing together.
    const repoPool = createPool(cfg.repoConcurrency || 12);
    const repos = await Promise.all(found.repos.map(entry => repoPool(async () => {
      let repo;
      try {
        repo = await scanRepo(cfg, entry, { git, scratch, discoveredLinked: linkedByMain.get(pathKey(entry.dir)) || [] });
      } catch (err) {
        repo = baseRepo(cfg, entry);
        repo.error = { code: 'scan-error', message: String(err?.message || err).slice(0, 300) };
        repo.summary = classify(repo);
      }
      done++;
      onProgress({ type: 'repo', done, total, repo });
      return repo;
    })));

    // Worktree folders whose main repo no longer exists anywhere.
    const known = new Set(found.repos.map(r => pathKey(r.dir)));
    const orphans = found.linked
      .filter(l => !known.has(pathKey(l.main)))
      .map(l => ({ path: l.dir, rel: relTo(cfg.root, l.dir) || l.dir, main: l.main }));

    const myOwners = resolveOwners(cfg, repos);
    for (const r of repos) r.kind = repoKind(r, myOwners);
    repos.sort((a, b) => a.id.localeCompare(b.id));
    return {
      version: VERSION, root: cfg.root, scannedAt: Date.now(), durationMs: Date.now() - started,
      myOwners, repos, orphans,
    };
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* temp dir cleanup is best effort */ }
  }
}

/** Rescan one repo by id, reusing the same rules as a full scan. */
export async function scanOne(cfg, id, { git } = {}) {
  git ||= makeGit({ pool: createPool(cfg.gitConcurrency), timeoutMs: cfg.gitTimeoutMs });
  const found = discover(cfg);
  const entry = found.repos.find(r => repoId(cfg, r.dir) === id);
  if (!entry) return null;
  const scratch = mkdtempSync(join(tmpdir(), 'finishline-objects-'));
  try {
    const main = pathKey(entry.dir);
    const discoveredLinked = found.linked.filter(worktree => pathKey(worktree.main) === main);
    const repo = await scanRepo(cfg, entry, { git, scratch, discoveredLinked });
    repo.kind = repoKind(repo, resolveOwners(cfg, [repo]));
    return repo;
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function repoId(cfg, dir) {
  return relTo(cfg.root, dir) || norm(dir);
}

function baseRepo(cfg, entry) {
  const id = repoId(cfg, entry.dir);
  const inside = relTo(cfg.root, entry.dir) !== null;
  const segments = id.split('/');
  const domainKey = inside ? segments[0] : '(outside)';
  return {
    id,
    name: inside && segments.length > 1 ? segments.slice(1).join('/') : segments.at(-1),
    domain: inside ? domainLabel(domainKey, cfg.domains) : 'Outside',
    domainKey,
    path: entry.dir,
    remotes: [], hasRemote: false, base: null, lastFetchAt: null, kind: 'local',
    checkouts: [], branches: [], branchCount: 0, mergedBranches: 0, commitCount: 0,
    newestTipAt: null, unpushedCapped: false, missingWorktrees: 0, fingerprint: null, error: null,
    incomplete: null, baseUncertain: false, landedCheckSkipped: false,
    stateNote: findStateNote(cfg, segments.at(-1)),
  };
}

function findStateNote(cfg, name) {
  if (!cfg.stateNotes?.abs) return null;
  const dir = join(cfg.stateNotes.abs, name);
  for (const file of cfg.stateNotes.files) {
    const path = join(dir, file);
    const at = mtimeOrNull(path);
    if (at) return { path: norm(path), file, updatedAt: at };
  }
  return null;
}

async function scanCheckout(cfg, git, target) {
  const checkout = {
    path: target.path, rel: relTo(cfg.root, target.path) || target.path, main: target.main,
    branch: null, detached: false, oid: null, initial: false, upstream: null, ahead: 0, behind: 0,
    staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0, stash: 0, files: [],
    newestChangeAt: null, operation: null, error: null,
  };
  const res = await git(target.path, ['status', '--porcelain=v2', '--branch', '--show-stash', '-z']);
  if (!res.ok) {
    checkout.error = explainGitError(res, target.path);
    return checkout;
  }
  const changes = [];
  Object.assign(checkout, parseStatus(res.stdout, { onFile: file => changes.push(file) }));
  checkout.operation = operationInProgress(target.gitDir);
  if (!target.main) checkout.stash = 0; // the stash is shared; count it once, on the main checkout
  if (changes.length) {
    const digest = createHash('sha256');
    checkout.newestChangeAt = await newestChange(target.path, changes, 40, digest);
    checkout.changeDigest = digest.digest('hex');
  }
  return checkout;
}

async function scanRepo(cfg, entry, { git, scratch, discoveredLinked }) {
  const repo = baseRepo(cfg, entry);
  const { gitDir } = entry;
  try { repo.remotes = parseRemotes(readFileSync(join(gitDir, 'config'), 'utf8')); } catch { /* no config yet */ }
  repo.hasRemote = repo.remotes.length > 0;
  repo.base = repo.hasRemote ? findBase(gitDir, repo.remotes) : null;
  repo.lastFetchAt = mtimeOrNull(join(gitDir, 'FETCH_HEAD'));

  const linked = listLinkedWorktrees(gitDir);
  repo.missingWorktrees = linked.filter(w => !w.exists).length;
  const targets = [
    { path: entry.dir, main: true, gitDir },
    ...linked.filter(w => w.exists).map(w => ({ path: w.path, main: false, gitDir: join(gitDir, 'worktrees', w.name) })),
  ];
  repo.checkouts = await Promise.all(targets.map(t => scanCheckout(cfg, git, t)));

  // Folders that claim to be this repo's worktree but that the repo no longer knows about.
  const visited = new Set(targets.map(t => pathKey(t.path)));
  for (const l of discoveredLinked) {
    if (visited.has(pathKey(l.dir))) continue;
    repo.checkouts.push({
      path: l.dir, rel: relTo(cfg.root, l.dir) || l.dir, main: false, branch: null, detached: false, oid: null,
      changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, stash: 0, files: [], newestChangeAt: null,
      operation: null,
      error: { code: 'broken', message: 'This folder says it is a worktree of this repo, but the repo no longer lists it.' },
    });
  }

  const main = repo.checkouts[0];
  if (main.error) {
    repo.error = main.error;
    repo.fingerprint = fingerprint([], repo.checkouts);
    repo.summary = classify(repo);
    return repo;
  }

  // A question git failed to answer must never read as "nothing to report". Main checkout
  // failures return above; here linked checkout failures coexist with any other known evidence.
  const incomplete = repo.checkouts.filter(c => c.error)
    .map(c => `${c.rel} could not be read: ${c.error.message}`);
  const failed = (what, res) => incomplete.push(`${what}: ${explainGitError(res, entry.dir).message}`);

  // "Done" means merged into the remote's default branch. When this clone does not record which
  // branch that is, the best available guess is whatever the main folder tracks, and the repo is
  // marked so it is never reported as finished on the strength of a guess.
  if (repo.hasRemote && !repo.base) {
    repo.baseUncertain = true;
    const remote = main.upstream && repo.remotes.find(r => main.upstream.startsWith(`${r.name}/`));
    if (remote) repo.base = main.upstream;
  }

  // Branches, with how far each is from its upstream and from the default branch.
  let refsRes = await git(entry.dir, ['for-each-ref', `--format=${refFormat(repo.base)}`, 'refs/heads',
    ...(repo.base ? [`refs/remotes/${repo.base}`] : [])]);
  if (!refsRes.ok && repo.base) {
    repo.base = null;
    repo.baseUncertain = true;
    refsRes = await git(entry.dir, ['for-each-ref', `--format=${refFormat(null)}`, 'refs/heads']);
  }
  if (!refsRes.ok) failed('Branches could not be listed', refsRes);
  const allRefs = refsRes.ok ? parseRefs(refsRes.stdout, !!repo.base) : [];
  const baseRef = repo.base ? allRefs.find(r => r.refname === `refs/remotes/${repo.base}`) : null;
  const heads = allRefs.filter(r => r.refname.startsWith('refs/heads/'));
  repo.branchCount = heads.length;
  repo.newestTipAt = heads.reduce((m, r) => Math.max(m, r.tipAt || 0), 0) || null;

  // Commits that exist on no remote, including ones only a detached worktree points at.
  let unpushed = { total: 0, oids: new Set(), bySource: new Map() };
  const detachedOids = [...new Set(repo.checkouts.filter(c => !c.error && c.detached && c.oid).map(c => c.oid))];
  const hasCommits = heads.length > 0 || detachedOids.length > 0;
  if (repo.hasRemote && hasCommits) {
    const res = await git(entry.dir, ['log', '--branches', ...detachedOids, '--not', '--remotes', '--source',
      '--format=%H%x1f%S%x1f%ct', `--max-count=${UNPUSHED_CAP}`]);
    if (res.ok) {
      unpushed = parseUnpushed(res.stdout);
      repo.unpushedCapped = unpushed.total >= UNPUSHED_CAP;
    } else failed('Unpushed commits could not be counted', res);
  } else if (!repo.hasRemote && hasCommits) {
    // Counted from every ref and every detached worktree, so an empty main folder cannot hide them.
    const res = await git(entry.dir, ['rev-list', '--count', '--all', ...detachedOids]);
    if (res.ok) repo.commitCount = Number(res.stdout.trim()) || 0;
    else failed('Commits could not be counted', res);
    if (!repo.newestTipAt && detachedOids.length) {
      const tip = await git(entry.dir, ['log', '-1', '--format=%ct', ...detachedOids]);
      if (tip.ok) repo.newestTipAt = Number(tip.stdout.trim()) * 1000 || null;
    }
  }

  const checkoutByBranch = new Map(repo.checkouts.filter(c => c.branch).map(c => [c.branch, c]));
  let branches = heads.map(r => {
    const name = r.refname.slice('refs/heads/'.length);
    const src = unpushed.bySource.get(name);
    return {
      name, oid: r.oid, tree: r.tree, upstream: r.upstream, gone: r.gone, ahead: r.ahead, behind: r.behind,
      tipAt: r.tipAt, subject: r.subject, baseAhead: r.baseAhead, baseBehind: r.baseBehind,
      checkout: checkoutByBranch.get(name)?.rel || null,
      unpushedTip: repo.hasRemote ? unpushed.oids.has(r.oid) : false,
      unpushedCount: src?.count || 0,
      landed: null,
    };
  });
  // A detached worktree is a nameless branch. Its commits may be on no remote at all, or on a
  // remote but not in the default branch; either way they are unfinished and no branch says so.
  for (const oid of detachedOids) {
    const where = repo.checkouts.find(c => c.oid === oid && c.detached)?.rel || null;
    const pseudo = {
      name: `(detached at ${oid.slice(0, 7)})`, oid, tree: null, upstream: null, gone: false, ahead: 0, behind: 0,
      tipAt: null, subject: 'Commits that no branch points to', baseAhead: null, baseBehind: null,
      checkout: where, unpushedTip: false, unpushedCount: 0, landed: null, detached: true,
    };
    if (unpushed.oids.has(oid)) {
      const src = unpushed.bySource.get(oid);
      branches.push({ ...pseudo, tipAt: src?.newestAt || null, unpushedTip: true, unpushedCount: src?.count || 0 });
    } else if (repo.hasRemote && repo.base) {
      const res = await git(entry.dir, ['log', '--format=%ct', '--max-count=1000', `refs/remotes/${repo.base}..${oid}`]);
      if (!res.ok) { failed('A detached worktree could not be compared with the default branch', res); continue; }
      const times = res.stdout.split('\n').filter(Boolean);
      if (times.length) branches.push({ ...pseudo, tipAt: Number(times[0]) * 1000 || null, baseAhead: times.length, subject: 'Pushed commits that no local branch points to' });
    }
  }

  // A squash can preserve a branch's content without preserving its commit history. Only use
  // the tree check once a complete history query has established which tips are on a remote.
  if (baseRef && !repo.baseUncertain && !repo.unpushedCapped && incomplete.length === 0) {
    const candidates = branches
      .filter(b => !b.unpushedTip && b.tree && (b.baseAhead || 0) > 0)
      .sort((a, b) => (b.tipAt || 0) - (a.tipAt || 0))
      .slice(0, MAX_LANDED_CHECKS);
    // A real merge would run any custom merge driver the repo's git config defines: a program of
    // its choosing, able to write anywhere and to return whatever result it likes. Where one is
    // configured the check is skipped and the branch simply stays listed as unfinished.
    let driversConfigured = false;
    if (candidates.some(b => b.baseBehind !== 0)) {
      const res = await git(entry.dir, ['config', '--get-regexp', '^merge\\..*\\.driver$']);
      driversConfigured = res.ok ? res.stdout.trim() !== '' : res.code !== 1; // exit 1 means "none"; anything else is unknown, so assume yes
      repo.landedCheckSkipped = driversConfigured;
    }
    await Promise.all(candidates.map(async b => {
      if (b.baseBehind === 0) { b.landed = b.tree === baseRef.tree; return; }
      if (driversConfigured) return;
      const res = await git(entry.dir, ['merge-tree', '--write-tree', `refs/remotes/${repo.base}`, `refs/heads/${b.name}`], {
        // New tree objects go to a throwaway directory; the repo's own objects are read-only alternates.
        env: { GIT_OBJECT_DIRECTORY: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitDir, 'objects') },
      });
      if (res.code === 0) b.landed = res.stdout.split('\n')[0].trim() === baseRef.tree;
      else if (res.code === 1) b.landed = false; // conflicts: definitely work that is not in the base
    }));
  }
  if (incomplete.length) repo.incomplete = incomplete.join(' ');

  repo.fingerprint = fingerprint(allRefs, repo.checkouts);
  const interesting = b => b.unpushedTip || (b.baseAhead || 0) > 0 || b.ahead > 0 || b.behind > 0 || b.gone || b.checkout;
  repo.mergedBranches = branches.filter(b => !interesting(b)).length;
  branches = branches.filter(interesting).sort((a, b) => (b.tipAt || 0) - (a.tipAt || 0));
  repo.branchesTruncated = Math.max(0, branches.length - MAX_BRANCHES);
  repo.branches = branches.slice(0, MAX_BRANCHES).map(({ tree, ...rest }) => rest);
  repo.summary = classify({ ...repo, branches });
  return repo;
}

function resolveOwners(cfg, repos) {
  if (cfg.myOwners?.length) return cfg.myOwners;
  const counts = new Map();
  for (const r of repos) {
    const origin = r.remotes.find(x => x.name === 'origin');
    if (origin?.owner) counts.set(origin.owner, (counts.get(origin.owner) || 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? [top[0]] : [];
}

/** local: no remote · mine · fork: mine plus someone else's upstream · clone: someone else's · hosted: not GitHub */
function repoKind(repo, myOwners) {
  if (!repo.hasRemote) return 'local';
  const mine = o => !!o && myOwners.some(m => m.toLowerCase() === o.toLowerCase());
  const github = repo.remotes.filter(r => r.owner);
  if (github.length === 0) return 'hosted';
  const anyMine = github.some(r => mine(r.owner));
  const anyOther = github.some(r => !mine(r.owner));
  if (anyMine && anyOther) return 'fork';
  return anyMine ? 'mine' : 'clone';
}

export function emptyScan(cfg) {
  return { version: VERSION, root: cfg.root, scannedAt: null, durationMs: 0, myOwners: [], repos: [], orphans: [] };
}
