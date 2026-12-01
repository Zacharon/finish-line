import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { applyCommands, readState, isParked, changedSinceParked } from '../src/store.mjs';
import { tempDir, cleanup } from './helpers.mjs';

after(cleanup);
const known = new Set(['a/one', 'a/two']);
const run = (dir, cmds, opts = {}) => applyCommands(dir, cmds, { actor: 'test', knownIds: known, ...opts });

test('focus, park and note are saved with a receipt for each', () => {
  const dir = tempDir();
  const [focus] = run(dir, [{ op: 'triage.set', repoId: 'a/one', value: 'focus' }]);
  assert.equal(focus.ok, true);
  assert.deepEqual([focus.entry.triage, focus.entry.rev, focus.receipt.beforeRev, focus.receipt.afterRev], ['focus', 1, 0, 1]);
  const [park] = run(dir, [{ op: 'triage.set', repoId: 'a/one', value: 'parked', fingerprint: 'fp1' }], { label: 'tidy-up' });
  assert.equal(park.entry.parkedFingerprint, 'fp1');
  assert.deepEqual([park.receipt.actor, park.receipt.label, park.receipt.before.triage, park.receipt.outcome], ['test', 'tidy-up', 'focus', 'committed']);
  const [note] = run(dir, [{ op: 'note.set', repoId: 'a/one', text: '  waiting on photos  ' }]);
  assert.equal(note.entry.note, 'waiting on photos');
  const state = readState(dir);
  assert.equal(state.repos['a/one'].rev, 3);
  assert.equal(state.receipts.length, 3, 'state and receipts live in the same file');
  assert.ok(isParked(state.repos['a/one'], { fingerprint: 'fp1' }));
  assert.ok(changedSinceParked(state.repos['a/one'], { fingerprint: 'fp2' }), 'a parked repo that changed says so');
});

test('invalid commands are refused before anything is written', () => {
  const dir = tempDir();
  const results = run(dir, [
    { op: 'triage.set', repoId: 'nope', value: 'focus' },
    { op: 'triage.set', repoId: 'a/one', value: 'banana' },
    { op: 'triage.set', repoId: 'a/one', value: 'parked' },
    { op: 'note.set', repoId: 'a/one', text: 'x'.repeat(501) },
    { op: 'delete.everything', repoId: 'a/one' },
    null,
  ]);
  assert.deepEqual(results.map(r => r.ok), [false, false, false, false, false, false]);
  assert.deepEqual(results.map(r => r.error.code), ['unknown-repo', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid']);
  assert.equal(existsSync(join(dir, 'state.json')), false);
});

test('a stale revision conflicts, so an old page cannot overwrite a newer change', () => {
  const dir = tempDir();
  run(dir, [{ op: 'note.set', repoId: 'a/one', text: 'first' }]);
  run(dir, [{ op: 'note.set', repoId: 'a/one', text: 'newer, from the command line' }]);
  const [stale] = run(dir, [{ op: 'note.set', repoId: 'a/one', text: 'old page', expectedRev: 1 }]);
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'conflict');
  assert.equal(stale.error.current.note, 'newer, from the command line');
  assert.equal(readState(dir).repos['a/one'].note, 'newer, from the command line');
});

test('undo is refused when something newer has happened', () => {
  const dir = tempDir();
  const [parked] = run(dir, [{ op: 'triage.set', repoId: 'a/two', value: 'parked', fingerprint: 'fp' }]);
  run(dir, [{ op: 'triage.set', repoId: 'a/two', value: 'focus' }]); // someone else acts
  const [undo] = run(dir, [{ op: 'triage.set', repoId: 'a/two', value: 'none', expectedRev: parked.entry.rev }]);
  assert.equal(undo.error.code, 'conflict');
  assert.equal(readState(dir).repos['a/two'].triage, 'focus');
});

test('a retry with the same key has one effect; a reused key with a different change is refused', () => {
  const dir = tempDir();
  const cmd = { op: 'note.set', repoId: 'a/one', text: 'once', key: 'k-1' };
  const [first] = run(dir, [cmd]);
  const [again] = run(dir, [cmd]);
  assert.equal(again.replayed, true);
  assert.equal(again.receipt.id, first.receipt.id);
  assert.equal(readState(dir).repos['a/one'].rev, 1);
  assert.equal(readState(dir).receipts.length, 1);
  const [mismatch] = run(dir, [{ ...cmd, text: 'something else' }]);
  assert.equal(mismatch.error.code, 'key-mismatch');
});

test('a batch reports each command on its own', () => {
  const dir = tempDir();
  const results = run(dir, [
    { op: 'triage.set', repoId: 'a/one', value: 'focus' },
    { op: 'triage.set', repoId: 'missing', value: 'focus' },
    { op: 'triage.set', repoId: 'a/two', value: 'parked', fingerprint: 'fp' },
  ]);
  assert.deepEqual(results.map(r => r.ok), [true, false, true]);
  assert.equal(readState(dir).receipts.length, 2);
});

test('a damaged state file is set aside, not silently overwritten', () => {
  const dir = tempDir();
  run(dir, [{ op: 'note.set', repoId: 'a/one', text: 'keep me' }]);
  writeFileSync(join(dir, 'state.json'), '{ this is not json');
  const state = readState(dir);
  assert.deepEqual(state.repos, {});
  assert.ok(readdirSync(dir).some(f => f.startsWith('state.damaged-')));
});

test('no temporary or lock files are left behind', () => {
  const dir = tempDir();
  run(dir, [{ op: 'note.set', repoId: 'a/one', text: 'tidy' }]);
  assert.deepEqual(readdirSync(dir), ['state.json']);
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).version, 1);
});
