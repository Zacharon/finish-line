import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { utimesSync } from 'node:fs';
import { fingerprint, summarize } from '../src/classify.mjs';
import { headline } from '../src/brief.mjs';
import { newestChange } from '../src/git.mjs';
import { scanOne } from '../src/scan.mjs';
import { changedSinceParked, isParked } from '../src/store.mjs';
import { cleanup, makeRepo, testConfig, tempDir, write } from './helpers.mjs';

after(cleanup);

test('the first 40 missing paths cannot hide a later timestamp', async () => {
  const dir = tempDir();
  write(dir, 'last', 'test');
  utimesSync(join(dir, 'last'), 1000000000, 1000000000);
  const files = Array.from({ length: 40 }, (_, i) => ({ path: String(i) }));
  assert.equal(await newestChange(dir, [...files, { path: 'last' }]), 1000000000000);
});

test('path replacement invalidates parking at the same count and time, ordering does not', () => {
  const hash = paths => fingerprint([], [{ path: 'r', changed: 2, newestChangeAt: 123, files: paths.map(path => ({ path })) }]);
  const parked = { triage: 'parked', parkedFingerprint: hash(['a', 'b']) };
  assert.ok(isParked(parked, { fingerprint: hash(['b', 'a']) }));
  assert.ok(changedSinceParked(parked, { fingerprint: hash(['a', 'c']) }));
});

test('a later edit outside the preview counts even if another file has a newer time', async () => {
  const root = tempDir();
  const dir = makeRepo(root, 'r');
  const cfg = testConfig(root);
  const stamp = (name, time) => utimesSync(join(dir, name), time, time);
  for (let i = 100; i <= 160; i++) {
    write(dir, String(i), 'a');
    stamp(String(i), 1000000000);
  }
  stamp('100', 1200000000);
  const before = await scanOne(cfg, 'r');
  assert.equal(before.checkouts[0].files.length, 60);
  assert.equal(before.checkouts[0].changed, 61);
  stamp('160', 1100000000);
  const afterEdit = await scanOne(cfg, 'r');
  assert.equal(afterEdit.checkouts[0].newestChangeAt, before.checkouts[0].newestChangeAt);
  assert.notEqual(afterEdit.fingerprint, before.fingerprint);
});

test('a parked dirty repository is separate from completed repositories', () => {
  const parked = { id: 'p', fingerprint: 'same', summary: { stage: 'unsaved' }, checkouts: [] };
  const done = { id: 'd', summary: { stage: 'done' }, checkouts: [] };
  const unreadable = { id: 'u', summary: { stage: 'unreadable' }, checkouts: [] };
  const triage = { p: { triage: 'parked', parkedFingerprint: 'same' } };
  const parkedOnly = headline(summarize([parked], triage));
  assert.match(parkedOnly, /1 repo is parked/);
  assert.doesNotMatch(parkedOnly, /Everything/);
  const mixed = headline(summarize([parked, done, unreadable], triage));
  assert.match(mixed, /1 repo could not be read/);
  assert.match(mixed, /1 repo is parked/);
  assert.match(mixed, /1 repo is complete/);
  const open = headline(summarize([parked, unreadable]));
  assert.match(open, /1 repo has changes/);
  assert.match(open, /1 repo could not be read/);
});
