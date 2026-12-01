import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, fingerprint, summarize } from '../src/classify.mjs';
import { stageLines, headline, agentPrompt, age, plural } from '../src/brief.mjs';

const checkout = (over = {}) => ({
  path: 'C:/w/r', rel: 'r', main: true, branch: 'main', detached: false, oid: 'a', upstream: 'origin/main', ahead: 0, behind: 0,
  staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0, stash: 0, files: [], newestChangeAt: null, operation: null, error: null, ...over,
});
const branch = (over = {}) => ({
  name: 'topic', oid: 'b', upstream: null, gone: false, ahead: 0, behind: 0, tipAt: 1000, subject: 's', baseAhead: 0, baseBehind: 0,
  checkout: null, unpushedTip: false, unpushedCount: 0, landed: null, ...over,
});
const repo = (over = {}) => ({
  id: 'x/r', name: 'r', path: 'C:/w/r', hasRemote: true, base: 'origin/main', checkouts: [checkout()], branches: [], commitCount: 0,
  branchCount: 1, newestTipAt: 5000, missingWorktrees: 0, error: null, ...over,
});

test('a repo sits at the earliest stage where it still has work', () => {
  assert.equal(classify(repo()).stage, 'done');
  const pushed = repo({ branches: [branch({ baseAhead: 3 })] });
  assert.equal(classify(pushed).stage, 'pushed');
  const local = repo({ branches: [branch({ baseAhead: 3 }), branch({ name: 'wip', unpushedTip: true, unpushedCount: 2 })] });
  assert.equal(classify(local).stage, 'local');
  assert.deepEqual([classify(local).local.commits, classify(local).pushed.branches], [2, 1]);
  const unsaved = repo({ ...local, checkouts: [checkout({ changed: 4, unstaged: 4, newestChangeAt: 9000 })] });
  const s = classify(unsaved);
  assert.equal(s.stage, 'unsaved');
  assert.deepEqual([s.unsaved.files, s.unsaved.checkouts, s.activityAt], [4, 1, 9000]);
});

test('a branch whose work already landed counts for nothing', () => {
  const s = classify(repo({ branches: [branch({ baseAhead: 4, landed: true }), branch({ name: 'b', unpushedTip: true, unpushedCount: 1, landed: true })] }));
  assert.equal(s.stage, 'done');
  assert.equal(s.landed, 2);
});

test('no remote means every commit is only on this PC', () => {
  const s = classify(repo({ hasRemote: false, base: null, commitCount: 12, branchCount: 2 }));
  assert.equal(s.stage, 'local');
  assert.deepEqual([s.local.kind, s.local.commits, s.local.branches], ['no-remote', 12, 2]);
  assert.equal(classify(repo({ hasRemote: false, base: null, commitCount: 0 })).stage, 'done', 'an empty repo has nothing to lose');
});

test('dirty worktrees, conflicts and unfinished operations all count as unsaved', () => {
  const s = classify(repo({ checkouts: [
    checkout({ changed: 2, newestChangeAt: 100 }),
    checkout({ main: false, path: 'C:/w/wt', rel: 'wt', changed: 5, conflicted: 1, newestChangeAt: 300 }),
    checkout({ main: false, path: 'C:/w/wt2', rel: 'wt2', operation: 'rebase' }),
    checkout({ main: false, path: 'C:/w/bad', rel: 'bad', error: { code: 'not-owner', message: 'x' } }),
  ] }));
  assert.deepEqual([s.unsaved.files, s.unsaved.checkouts, s.unsaved.conflicts, s.unsaved.newestAt], [7, 3, 1, 300]);
  assert.deepEqual(s.unsaved.operations, ['rebase']);
  assert.equal(s.unreadable, 1);
});

test('an unreadable repo is its own stage, never mistaken for done', () => {
  const s = classify(repo({ error: { code: 'not-owner', message: 'no' }, checkouts: [checkout({ error: { code: 'not-owner', message: 'no' } })] }));
  assert.equal(s.stage, 'unreadable');
});

test('behind: the main folder lagging its upstream or the default branch', () => {
  assert.deepEqual(classify(repo({ checkouts: [checkout({ behind: 6 })] })).behind, { by: 6, of: 'origin/main' });
  const onTopic = repo({ checkouts: [checkout({ branch: 'topic', upstream: null })], branches: [branch({ baseBehind: 40 })] });
  assert.deepEqual(classify(onTopic).behind, { by: 40, of: 'origin/main' });
});

test('the fingerprint moves when a branch moves or a file changes, and only then', () => {
  const refs = [{ refname: 'refs/heads/a', oid: '1' }, { refname: 'refs/heads/b', oid: '2' }];
  const base = fingerprint(refs, [checkout()]);
  assert.equal(base, fingerprint([...refs].reverse(), [checkout()]), 'order does not matter');
  assert.notEqual(base, fingerprint([{ refname: 'refs/heads/a', oid: '9' }, refs[1]], [checkout()]));
  assert.notEqual(base, fingerprint(refs, [checkout({ changed: 1 })]));
  assert.notEqual(base, fingerprint(refs, [checkout({ changed: 0, newestChangeAt: 5 })]));
});

test('totals count each repo once and leave parked ones out', () => {
  const mk = (id, over) => { const r = repo({ id, ...over }); r.summary = classify(r); r.fingerprint = 'fp-' + id; return r; };
  const repos = [
    mk('a', { checkouts: [checkout({ changed: 1, newestChangeAt: 50 })] }),
    mk('b', { branches: [branch({ unpushedTip: true, unpushedCount: 1 })] }),
    mk('c', { hasRemote: false, base: null, commitCount: 3 }),
    mk('d', { branches: [branch({ baseAhead: 1 })] }),
    mk('e', {}),
    mk('f', { checkouts: [checkout({ changed: 1, newestChangeAt: 10 })] }),
  ];
  const totals = summarize(repos, { f: { triage: 'parked', parkedFingerprint: 'fp-f' }, a: { triage: 'parked', parkedFingerprint: 'stale' } });
  assert.deepEqual([totals.unsaved, totals.local, totals.noRemote, totals.pushed, totals.done, totals.parked], [1, 1, 1, 1, 1, 1]);
  assert.equal(totals.oldestUnsaved.id, 'a', 'a parked repo is not the headline');
});

test('wording: headline, stage lines and the agent handoff', () => {
  assert.equal(headline({ repos: 0 }), 'No repositories found yet.');
  assert.equal(headline({ repos: 3, unsaved: 0, local: 0, noRemote: 0, pushed: 0, unreadable: 0 }), 'Everything is saved, pushed and merged.');
  assert.equal(headline({ repos: 9, unsaved: 2, local: 1, noRemote: 3, pushed: 1, unreadable: 0 }),
    '2 repos have changes not saved in a commit, 1 more has commits that never left this PC, 3 have no remote at all and 1 is pushed and waiting on a merge.');
  assert.equal(headline({ repos: 9, unsaved: 0, local: 0, noRemote: 0, pushed: 1, unreadable: 0 }), '1 repo is pushed and waiting on a merge.');

  const r = repo({ checkouts: [checkout({ changed: 2, unstaged: 2, newestChangeAt: Date.now() - 3 * 86400000, files: [{ path: 'a.js', kind: 'modified' }] })],
    branches: [branch({ name: 'wip', unpushedTip: true, unpushedCount: 3 }), branch({ name: 'pr', baseAhead: 2 })] });
  r.summary = classify(r);
  const lines = stageLines(r).map(l => l.text);
  assert.match(lines[0], /^2 changed files not in any commit; last touched 3 days ago$/);
  assert.match(lines[1], /^3 commits on 1 branch not on any remote/);
  assert.match(lines[2], /^1 branch pushed but not in origin\/main/);
  const prompt = agentPrompt(r);
  assert.match(prompt, /Repository: C:\/w\/r/);
  assert.match(prompt, /Branches not on a remote: wip/);
  assert.match(prompt, /Do not push, merge, delete branches or remove worktrees without my go-ahead\./);
  assert.equal(plural(1, 'branch', 'branches'), '1 branch');
  assert.equal(plural(1200, 'file'), '1,200 files');
  assert.equal(age(null), 'unknown');
  assert.equal(age(Date.now() - 5 * 60000), '5 min ago');
});
