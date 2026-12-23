import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, makeRepo, tempDir } from './helpers.mjs';
import { loadConfig } from '../src/config.mjs';
import { discover } from '../src/discover.mjs';

test('a root reached through a link lists each repo once, by its real path', () => {
  const base = tempDir('linked-root-');
  const real = join(base, 'real');
  mkdirSync(real);
  const repo = makeRepo(real, 'app');
  git(repo, 'worktree', 'add', '-q', '-b', 'side', join(real, 'app-side'));
  symlinkSync(real, join(base, 'link'), 'junction');
  const path = join(base, 'config.json');
  writeFileSync(path, JSON.stringify({ root: './link' }));

  const cfg = loadConfig(path);
  assert.equal(cfg.root, real.replaceAll('\\', '/'));
  const found = discover(cfg);
  assert.deepEqual(found.repos.map(r => r.dir), [repo]);
  assert.equal(found.linked.length, 1);
});

test('a root that does not exist keeps the name you gave', () => {
  const base = tempDir('missing-root-');
  const path = join(base, 'config.json');
  writeFileSync(path, JSON.stringify({ root: './nope' }));
  assert.equal(loadConfig(path).root, join(base, 'nope').replaceAll('\\', '/'));
});
