import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rescanRepo, runScan } from '../src/core.mjs';
import { createApp } from '../src/server.mjs';
import { cleanup, makeRepo, tempDir, testConfig, write } from './helpers.mjs';

after(cleanup);

test('overlapping rechecks preserve both rows in the browser and CLI report', async t => {
  const root = tempDir('cache-');
  const alpha = makeRepo(root, 'alpha', { remote: true });
  const beta = makeRepo(root, 'beta', { remote: true });
  const cfg = testConfig(root);
  const configPath = join(root, 'fixture-config.json');
  writeFileSync(configPath, JSON.stringify({ root: '.', skipDirs: cfg.skipDirs }));
  const snapshot = await runScan(cfg);
  assert.ok(snapshot.repos.every(repo => repo.summary.stage === 'done'));

  write(alpha, 'README.md', 'alpha edited\n');
  write(beta, 'README.md', 'beta edited\n');
  const rechecks = await Promise.all([rescanRepo(cfg, 'alpha'), rescanRepo(cfg, 'beta')]);
  assert.ok(rechecks.every(repo => repo.summary.stage === 'unsaved'));

  const { server, token } = createApp(cfg);
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/view`, {
    headers: { 'x-finishline-token': token },
  });
  assert.equal(response.status, 200);
  const browser = await response.json();

  const cli = fileURLToPath(new URL('../finishline.mjs', import.meta.url));
  const report = JSON.parse(execFileSync(process.execPath, [cli, 'brief', '--json'], {
    encoding: 'utf8', env: { ...process.env, FINISHLINE_CONFIG: configPath, FINISHLINE_DATA: cfg.dataDir },
  }));
  const expected = [['alpha', 'unsaved'], ['beta', 'unsaved']];
  const stages = (repos, stage) => repos.map(repo => [repo.id, stage(repo)]).sort();
  assert.deepEqual(stages(browser.repos, repo => repo.summary.stage), expected);
  assert.deepEqual(stages(report.repos, repo => repo.stage), expected);
  assert.equal(browser.scannedAt, snapshot.scannedAt);
  assert.equal(report.scannedAt, snapshot.scannedAt);
});
