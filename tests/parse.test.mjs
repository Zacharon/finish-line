import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStatus, parseRefs, refFormat, parseUnpushed, parseRemotes, describeRemote, explainGitError } from '../src/git.mjs';
import { extract } from '../src/notes.mjs';
import { domainLabel } from '../src/config.mjs';

const z = parts => parts.join('\0') + '\0';

test('status: branch headers, counts and file kinds', () => {
  const s = parseStatus(z([
    '# branch.oid 1111111111111111111111111111111111111111',
    '# branch.head feature/x',
    '# branch.upstream origin/feature/x',
    '# branch.ab +3 -2',
    '# stash 2',
    '1 .M N... 100644 100644 100644 aaa bbb src/edited file.js',
    '1 M. N... 100644 100644 100644 aaa bbb staged.js',
    '1 MM N... 100644 100644 100644 aaa bbb both.js',
    '2 R. N... 100644 100644 100644 aaa bbb R100 new name.js', 'old name.js',
    'u UU N... 100644 100644 100644 100644 aaa bbb ccc conflicted.js',
    '? notes/new file.md',
    '! ignored.log',
  ]));
  assert.equal(s.branch, 'feature/x');
  assert.equal(s.upstream, 'origin/feature/x');
  assert.deepEqual([s.ahead, s.behind, s.stash], [3, 2, 2]);
  assert.deepEqual([s.staged, s.unstaged, s.untracked, s.conflicted], [3, 2, 1, 1]);
  assert.equal(s.changed, 6, 'ignored files and the rename source are not counted');
  assert.deepEqual(s.files.map(f => [f.path, f.kind]), [
    ['src/edited file.js', 'modified'], ['staged.js', 'staged'], ['both.js', 'modified'],
    ['new name.js', 'staged'], ['conflicted.js', 'conflict'], ['notes/new file.md', 'untracked'],
  ]);
});

test('status: detached head, brand-new repo, and the file cap', () => {
  const detached = parseStatus(z(['# branch.oid abc', '# branch.head (detached)']));
  assert.equal(detached.detached, true);
  assert.equal(detached.branch, null);
  const initial = parseStatus(z(['# branch.oid (initial)', '# branch.head main']));
  assert.equal(initial.initial, true);
  assert.equal(initial.oid, null);
  const many = parseStatus(z(Array.from({ length: 100 }, (_, i) => `? f${i}`)), { maxFiles: 10 });
  assert.equal(many.changed, 100);
  assert.equal(many.files.length, 10);
});

test('refs: tracking, gone upstream and distance from the base', () => {
  const line = (...f) => f.join('\x1f');
  const refs = parseRefs([
    line('refs/heads/main', 'a1', 'origin/main', 'behind 4', '1700000000', 'C:/w/repo', 't1', '0 4', 'Initial'),
    line('refs/heads/topic', 'b2', 'origin/topic', 'ahead 2, behind 1', '1700000100', '', 't2', '5 1', 'Subject with | pipe'),
    line('refs/heads/old', 'c3', 'origin/old', 'gone', '1600000000', '', 't3', '1 9', 'Old'),
    line('refs/heads/plain', 'd4', '', '', '1700000200', '', 't4', '0 0', ''),
  ].join('\n'), true);
  assert.equal(refs.length, 4);
  assert.deepEqual([refs[0].behind, refs[0].baseBehind, refs[0].worktreePath], [4, 4, 'C:/w/repo']);
  assert.deepEqual([refs[1].ahead, refs[1].behind, refs[1].baseAhead, refs[1].subject], [2, 1, 5, 'Subject with | pipe']);
  assert.equal(refs[2].gone, true);
  assert.equal(refs[3].upstream, null);
  assert.equal(refs[1].tipAt, 1700000100000);
  assert.match(refFormat('origin/main'), /ahead-behind:origin\/main/);
  assert.doesNotMatch(refFormat(null), /ahead-behind/);
});

test('unpushed commits are counted once and attributed to a branch', () => {
  const u = parseUnpushed(['h1\x1ftopic\x1f1700000300', 'h2\x1ftopic\x1f1700000200', 'h3\x1frefs/heads/other\x1f1700000100'].join('\n'));
  assert.equal(u.total, 3);
  assert.equal(u.bySource.get('topic').count, 2);
  assert.equal(u.bySource.get('other').count, 1);
  assert.equal(u.bySource.get('topic').newestAt, 1700000300000);
  assert.ok(u.oids.has('h3'));
});

test('remotes: GitHub in every spelling, and nothing else leaks', () => {
  assert.deepEqual(describeRemote('https://github.com/Someone/some-repo.git').label, 'Someone/some-repo');
  assert.equal(describeRemote('git@github.com:Someone/some-repo.git').web, 'https://github.com/Someone/some-repo');
  assert.equal(describeRemote('ssh://git@github.com/Someone/some-repo').owner, 'Someone');
  const other = describeRemote('https://git.example.com/team/project.git');
  assert.deepEqual([other.web, other.owner, other.label], [null, null, 'git.example.com']);
  const local = describeRemote('C:/somewhere/else.git');
  assert.equal(local.web, null);
});

test('remotes: a token embedded in a URL is never kept', () => {
  const remotes = parseRemotes([
    '[core]', '\tbare = false',
    '[remote "origin"]', '\turl = https://user:ghp_SECRETSECRET@github.com/Someone/private-repo.git', '\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '[remote "mirror"]', '\turl = https://oauth2:SECRET2@git.example.com/a/b.git',
    '[branch "main"]', '\tremote = origin',
  ].join('\n'));
  assert.equal(remotes.length, 2);
  assert.equal(remotes[0].web, 'https://github.com/Someone/private-repo');
  assert.doesNotMatch(JSON.stringify(remotes), /SECRET/);
});

test('git errors become something a person can act on', () => {
  const dubious = explainGitError({ stderr: "fatal: detected dubious ownership in repository at 'C:/x'" }, 'C:\\x');
  assert.equal(dubious.code, 'not-owner');
  assert.match(dubious.fix, /safe\.directory "C:\/x"/);
  assert.equal(explainGitError({ stderr: '', timedOut: true }).code, 'timeout');
  assert.equal(explainGitError({ stderr: '', missing: true }).code, 'no-git');
  assert.equal(explainGitError({ stderr: 'fatal: not a git repository: C:/gone' }).code, 'broken');
});

test('notes: frontmatter and headings are dropped; a marked paragraph can be picked out', () => {
  const text = '---\nupdated: 2026-01-01\n---\n# Now\n\nIntro line.\n\n- **Focus:** one thing\n- Second\n\n**Next single action:** push the\nbranch today.\n\n| a | b |\n';
  assert.deepEqual(extract(text), ['Intro line.', '- **Focus:** one thing', '- Second', '**Next single action:** push the', 'branch today.']);
  assert.deepEqual(extract(text, '**Next single action:**'), ['push the branch today.']);
  assert.deepEqual(extract(text, '**Missing:**'), []);
});

test('area names come from folder names', () => {
  assert.equal(domainLabel('10_Business'), 'Business');
  assert.equal(domainLabel('_worktrees'), 'Worktrees');
  assert.equal(domainLabel('_artifacts', { _artifacts: 'Scratch' }), 'Scratch');
  assert.equal(domainLabel('plain'), 'Plain');
});
