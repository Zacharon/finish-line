// End to end against real (temporary) git repositories: one per situation the tool has to recognise.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { scanAll, scanOne } from '../src/scan.mjs';
import { readCache, runScan, view } from '../src/core.mjs';
import { agentPrompt } from '../src/brief.mjs';
import { git, tempDir, makeRepo, commit, write, testConfig, listing, cleanup } from './helpers.mjs';

let root, cfg, scan, before_;
const repo = name => scan.repos.find(r => r.id === `area/${name}`);

before(async () => {
  root = tempDir('root-');
  const area = join(root, 'area');
  mkdirSync(area, { recursive: true });

  makeRepo(area, 'done', { remote: true });

  const unsaved = makeRepo(area, 'unsaved', { remote: true });
  write(unsaved, 'README.md', '# changed\n');
  write(unsaved, 'new file.txt', 'new\n');

  const unpushed = makeRepo(area, 'unpushed', { remote: true });
  commit(unpushed, 'a.txt', 'a\n');
  commit(unpushed, 'b.txt', 'b\n');

  const local = makeRepo(area, 'no-remote');
  commit(local, 'second.txt', '2\n');

  const pushed = makeRepo(area, 'pushed', { remote: true });
  git(pushed, 'checkout', '-q', '-b', 'feature/thing');
  commit(pushed, 'feature.txt', 'f\n');
  git(pushed, 'push', '-q', '-u', 'origin', 'feature/thing');
  git(pushed, 'checkout', '-q', 'main');

  // A branch that was squash-merged: its commits are not in main, but its content is.
  const squashed = makeRepo(area, 'squashed', { remote: true });
  git(squashed, 'checkout', '-q', '-b', 'topic');
  commit(squashed, 'one.txt', '1\n');
  commit(squashed, 'two.txt', '2\n');
  git(squashed, 'push', '-q', '-u', 'origin', 'topic');
  git(squashed, 'checkout', '-q', 'main');
  commit(squashed, 'other.txt', 'unrelated work on main\n');
  git(squashed, 'merge', '-q', '--squash', 'topic');
  git(squashed, 'commit', '-q', '-m', 'Squash topic');
  git(squashed, 'push', '-q', 'origin', 'main');

  // A linked worktree with its own unsaved change, plus one whose folder was deleted.
  const wt = makeRepo(area, 'worktrees', { remote: true });
  git(wt, 'worktree', 'add', '-q', '-b', 'side', join(root, 'trees', 'side'));
  write(join(root, 'trees', 'side'), 'draft.md', 'draft\n');
  git(wt, 'worktree', 'add', '-q', '-b', 'gone', join(root, 'trees', 'gone'));
  rmSync(join(root, 'trees', 'gone'), { recursive: true, force: true });

  // A detached worktree holding a commit no branch points to.
  const detached = makeRepo(area, 'detached', { remote: true });
  git(detached, 'worktree', 'add', '-q', '--detach', join(root, 'trees', 'loose'));
  commit(join(root, 'trees', 'loose'), 'loose.txt', 'loose\n');

  // Nested and ignored places.
  makeRepo(join(area, 'group'), 'nested');
  makeRepo(join(root, 'node_modules'), 'ignored');

  cfg = testConfig(root);
  before_ = listing(join(squashed, '.git'));
  scan = await scanAll(cfg);
});
after(cleanup);

test('finds every repo, groups worktrees under their repo, skips ignored folders', () => {
  assert.deepEqual(scan.repos.map(r => r.id), [
    'area/detached', 'area/done', 'area/group/nested', 'area/no-remote', 'area/pushed', 'area/squashed',
    'area/unpushed', 'area/unsaved', 'area/worktrees',
  ]);
  assert.equal(repo('group/nested').domain, 'Area');
  assert.deepEqual(scan.orphans, []);
});

test('clean, pushed and merged is across the line', () => {
  const r = repo('done');
  assert.equal(r.summary.stage, 'done');
  assert.equal(r.base, 'origin/main');
  assert.equal(r.checkouts[0].branch, 'main');
});

test('edited and new files are not saved', () => {
  const r = repo('unsaved');
  assert.equal(r.summary.stage, 'unsaved');
  assert.equal(r.summary.unsaved.files, 2);
  assert.deepEqual(r.checkouts[0].files.map(f => [f.path, f.kind]).sort(), [['README.md', 'modified'], ['new file.txt', 'untracked']]);
  assert.ok(Date.now() - r.summary.unsaved.newestAt < 120000, 'knows when it was last touched');
});

test('commits that were never pushed are counted exactly', () => {
  const r = repo('unpushed');
  assert.equal(r.summary.stage, 'local');
  assert.deepEqual([r.summary.local.kind, r.summary.local.commits, r.summary.local.branches], ['unpushed', 2, 1]);
  assert.equal(r.checkouts[0].ahead, 2);
});

test('a repo with no remote reports all its commits as local', () => {
  const r = repo('no-remote');
  assert.equal(r.kind, 'local');
  assert.deepEqual([r.summary.stage, r.summary.local.kind, r.summary.local.commits], ['local', 'no-remote', 2]);
});

test('a pushed branch that is not in main is waiting on a merge', () => {
  const r = repo('pushed');
  assert.equal(r.summary.stage, 'pushed');
  assert.equal(r.summary.pushed.branches, 1);
  const b = r.branches.find(x => x.name === 'feature/thing');
  assert.deepEqual([b.unpushedTip, b.baseAhead, b.landed, b.upstream], [false, 1, false, 'origin/feature/thing']);
});

test('a squash-merged branch is recognised as already across', () => {
  const r = repo('squashed');
  const b = r.branches.find(x => x.name === 'topic');
  assert.equal(b.baseAhead, 2, 'git alone still says the branch is ahead');
  assert.equal(b.landed, true);
  assert.equal(r.summary.stage, 'done');
  assert.equal(r.summary.landed, 1);
});

test('a matching tree cannot hide commits that exist only on this PC', async () => {
  const folder = tempDir('same-tree-');
  const path = makeRepo(folder, 'reverted', { remote: true });
  git(path, 'checkout', '-q', '-b', 'topic');
  commit(path, 'README.md', 'work worth keeping in history\n');
  git(path, 'revert', '--no-edit', 'HEAD');
  git(path, 'checkout', '-q', 'main');
  assert.equal(git(path, 'rev-parse', 'topic^{tree}'), git(path, 'rev-parse', 'main^{tree}'));

  const config = testConfig(folder);
  const r = await scanOne(config, 'reverted');
  assert.equal(r.summary.stage, 'local');
  assert.deepEqual([r.summary.local.commits, r.summary.landed], [2, 0]);
  const topic = r.branches.find(b => b.name === 'topic');
  assert.equal(topic.unpushedTip, true);
  assert.notEqual(topic.landed, true);

  await runScan(config);
  const report = view(config);
  assert.equal(report.totals.local, 1);
  assert.match(agentPrompt(report.repos[0]), /Branches not on a remote: topic/);

  const cachePath = join(config.dataDir, 'cache.json');
  const legacy = JSON.parse(readFileSync(cachePath, 'utf8'));
  delete legacy.cacheRevision;
  writeFileSync(cachePath, JSON.stringify(legacy));
  assert.equal(readCache(config).scannedAt, null, 'a pre-fix cache is rebuilt on the next full check');
});

test('the scan leaves a repository exactly as it found it', () => {
  assert.deepEqual(listing(join(root, 'area', 'squashed', '.git')), before_, 'no objects, index or refs were written');
});

test('worktrees: unsaved work in a side folder counts, a deleted folder is reported', () => {
  const r = repo('worktrees');
  assert.equal(r.checkouts.length, 2);
  assert.equal(r.summary.stage, 'unsaved');
  assert.deepEqual([r.summary.unsaved.files, r.summary.unsaved.checkouts], [1, 1]);
  assert.equal(r.checkouts[1].branch, 'side');
  assert.equal(r.checkouts[1].main, false);
  assert.equal(r.summary.missingWorktrees, 1);
});

test('a commit only a detached worktree points to is not lost from view', () => {
  const r = repo('detached');
  assert.equal(r.summary.stage, 'local');
  assert.equal(r.summary.local.commits, 1);
  assert.match(r.branches.find(b => b.detached).name, /^\(detached at [0-9a-f]{7}\)$/);
});

test('the fingerprint changes when the repo changes, and rescanning one repo sees it', async () => {
  const beforeFp = repo('done').fingerprint;
  const same = await scanOne(cfg, 'area/done');
  assert.equal(same.fingerprint, beforeFp);
  writeFileSync(join(root, 'area', 'done', 'README.md'), '# edited\n');
  const changed = await scanOne(cfg, 'area/done');
  assert.notEqual(changed.fingerprint, beforeFp);
  assert.equal(changed.summary.stage, 'unsaved');
  assert.equal(await scanOne(cfg, 'area/does-not-exist'), null);
});

test('a repo git cannot read is reported, not dropped', async () => {
  const broken = join(root, 'area', 'broken');
  mkdirSync(join(broken, '.git'), { recursive: true }); // a .git folder with nothing in it
  const rescanned = await scanAll(cfg);
  const r = rescanned.repos.find(x => x.id === 'area/broken');
  assert.equal(r.summary.stage, 'unreadable');
  assert.ok(r.error.message.length > 0);
  rmSync(broken, { recursive: true, force: true });
});
