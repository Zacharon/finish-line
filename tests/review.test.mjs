// Regression tests for defects an independent review reproduced on 2026-11-16. Each one was a way
// for unfinished work to be reported as finished, which is the one mistake this tool must not make.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, existsSync } from 'node:fs';
import { scanAll, scanOne } from '../src/scan.mjs';
import { makeGit } from '../src/git.mjs';
import { stageLines } from '../src/brief.mjs';
import { git, tempDir, makeRepo, commit, write, testConfig, listing, cleanup } from './helpers.mjs';

after(cleanup);

async function scanOnly(root) {
  const scan = await scanAll(testConfig(root));
  return name => scan.repos.find(r => r.id === `area/${name}`);
}
function area() {
  const root = tempDir('review-');
  mkdirSync(join(root, 'area'), { recursive: true });
  return { root, dir: join(root, 'area') };
}

test('a repo-configured merge program is never run, and cannot fake "already across"', async () => {
  const { root, dir } = area();
  const repo = makeRepo(dir, 'driver', { remote: true });
  commit(repo, '.gitattributes', '*.txt merge=custom\n');
  commit(repo, 'work.txt', 'original\n');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'wip');
  commit(repo, 'work.txt', 'unique work on the branch\n');
  git(repo, 'push', '-q', '-u', 'origin', 'wip');
  git(repo, 'checkout', '-q', 'main');
  commit(repo, 'work.txt', 'different work on main\n');
  git(repo, 'push', '-q', 'origin', 'main');
  // A driver that claims every merge succeeded and keeps main's side: the branch's work vanishes.
  const marker = join(root, 'driver-ran.txt').replaceAll('\\', '/');
  git(repo, 'config', 'merge.custom.driver', `echo ran > "${marker}"`);
  const before = listing(join(repo, '.git'));

  const r = (await scanOnly(root))('driver');
  const wip = r.branches.find(b => b.name === 'wip');
  assert.notEqual(wip.landed, true, 'work that conflicts with main is not "already across"');
  assert.equal(r.summary.stage, 'pushed');
  assert.equal(r.summary.landed, 0);
  assert.equal(r.landedCheckSkipped, true);
  assert.equal(existsSync(marker), false, 'the configured program was not started');
  assert.deepEqual(listing(join(repo, '.git')), before, 'nothing inside .git changed');
});

test('without a configured merge program the same conflict is still judged correctly', async () => {
  const { root, dir } = area();
  const repo = makeRepo(dir, 'plain', { remote: true });
  commit(repo, 'work.txt', 'original\n');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'wip');
  commit(repo, 'work.txt', 'unique work on the branch\n');
  git(repo, 'push', '-q', '-u', 'origin', 'wip');
  git(repo, 'checkout', '-q', 'main');
  commit(repo, 'work.txt', 'different work on main\n');
  git(repo, 'push', '-q', 'origin', 'main');
  const r = (await scanOnly(root))('plain');
  assert.equal(r.branches.find(b => b.name === 'wip').landed, false);
  assert.equal(r.summary.stage, 'pushed');
});

test('a remote whose default branch is not recorded is never reported as merged', async () => {
  const { root, dir } = area();
  const repo = join(dir, 'odd-default').replaceAll('\\', '/');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'release');
  commit(repo, 'README.md', '# odd\n', 'first');
  const bare = join(root, '.remotes', 'odd.git');
  mkdirSync(bare, { recursive: true });
  git(bare, 'init', '-q', '--bare');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-q', '-u', 'origin', 'release');

  let r = (await scanOnly(root))('odd-default');
  assert.equal(r.summary.stage, 'pushed', 'not "done": the tool cannot know what the default branch is');
  assert.equal(r.summary.pushed.unknown, true);
  assert.equal(r.summary.baseUncertain, true);
  assert.match(stageLines(r)[0].text, /whether it is merged cannot be told/);

  // A feature branch is still measured against the best guess, and still shows as waiting.
  git(repo, 'checkout', '-q', '-b', 'feature');
  commit(repo, 'f.txt', 'f\n');
  git(repo, 'push', '-q', '-u', 'origin', 'feature');
  git(repo, 'checkout', '-q', 'release');
  r = (await scanOnly(root))('odd-default');
  assert.deepEqual([r.summary.stage, r.summary.pushed.branches, r.base], ['pushed', 1, 'origin/release']);

  // Once the clone records the default branch, the answer is trusted.
  git(repo, 'branch', '-q', '-D', 'feature');
  git(repo, 'remote', 'set-head', 'origin', 'release');
  r = (await scanOnly(root))('odd-default');
  assert.deepEqual([r.summary.stage, r.summary.baseUncertain], ['done', false]);
});

test('pushed commits that only a detached worktree points to still count as not merged', async () => {
  const { root, dir } = area();
  const repo = makeRepo(dir, 'detached-pushed', { remote: true });
  git(repo, 'checkout', '-q', '-b', 'topic');
  commit(repo, 't.txt', 't\n');
  commit(repo, 'u.txt', 'u\n');
  git(repo, 'push', '-q', 'origin', 'topic');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'worktree', 'add', '-q', '--detach', join(root, 'trees', 'loose'), 'topic');
  git(repo, 'branch', '-q', '-D', 'topic');
  const r = (await scanOnly(root))('detached-pushed');
  assert.equal(r.summary.stage, 'pushed');
  assert.equal(r.summary.pushed.branches, 1);
  const pseudo = r.branches.find(b => b.detached);
  assert.deepEqual([pseudo.baseAhead, pseudo.unpushedTip], [2, false]);
});

test('commits held only by a detached worktree count even when the main folder is empty', async () => {
  const { root, dir } = area();
  const repo = makeRepo(dir, 'unborn');
  commit(repo, 'second.txt', '2\n');
  git(repo, 'worktree', 'add', '-q', '--detach', join(root, 'trees', 'holder'));
  git(repo, 'checkout', '-q', '--orphan', 'empty');
  git(repo, 'rm', '-rf', '-q', '.');
  git(repo, 'branch', '-q', '-D', 'main');
  const r = (await scanOnly(root))('unborn');
  assert.equal(r.checkouts[0].initial, true, 'the main folder is on a branch with no commits');
  assert.deepEqual([r.summary.stage, r.summary.local.kind, r.summary.local.commits], ['local', 'no-remote', 2]);
});

test('a question git fails to answer never reads as "done"', async () => {
  const { root, dir } = area();
  makeRepo(dir, 'flaky', { remote: true });
  makeRepo(dir, 'fine', { remote: true });
  const cfg = testConfig(root);
  const real = makeGit();
  for (const failing of ['for-each-ref', 'log']) {
    const flaky = (cwd, args, opts) => (cwd.endsWith('flaky') && args[0] === failing
      ? Promise.resolve({ ok: false, code: 128, stdout: '', stderr: 'fatal: simulated failure', timedOut: false, missing: false })
      : real(cwd, args, opts));
    const scan = await scanAll(cfg, { git: flaky });
    const r = scan.repos.find(x => x.id === 'area/flaky');
    assert.equal(r.summary.stage, 'unreadable', `${failing} failing`);
    assert.match(r.summary.incomplete, /simulated failure/);
    assert.match(stageLines(r)[0].text, /^Not fully checked\./);
    assert.equal(scan.repos.find(x => x.id === 'area/fine').summary.stage, 'done', 'other repos are unaffected');
  }
});

test('an unreadable linked checkout prevents a clean repo from appearing finished', async () => {
  const { root, dir } = area();
  const repo = makeRepo(dir, 'partial', { remote: true });
  const linked = join(root, 'trees', 'side').replaceAll('\\', '/');
  git(repo, 'worktree', 'add', '-q', '-b', 'side', linked);
  const cfg = testConfig(root);
  const real = makeGit();
  const gitWithFailedStatus = (cwd, args, options) => {
    if (cwd === linked && args[0] === 'status') {
      return Promise.resolve({ ok: false, code: 128, stderr: 'fatal: simulated status failure' });
    }
    return real(cwd, args, options);
  };
  const options = { git: gitWithFailedStatus };

  const scan = await scanAll(cfg, options);
  const partial = scan.repos.find(r => r.id === 'area/partial');
  assert.equal(partial.summary.stage, 'unreadable');
  assert.equal(partial.summary.unreadable, 1);
  assert.match(stageLines(partial)[0].text, /trees\/side.*simulated status failure/);

  write(repo, 'README.md', 'known local edits\n');
  const dirty = await scanOne(cfg, 'area/partial', options);
  assert.equal(dirty.summary.stage, 'unsaved');
  assert.deepEqual(stageLines(dirty).map(line => line.stage), ['unreadable', 'unsaved']);
});
