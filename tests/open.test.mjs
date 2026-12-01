// The editor is started through cmd.exe on Windows, which parses its arguments. This proves a
// folder name with spaces arrives intact, and that names cmd.exe could misread are refused.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { runScan, openTarget } from '../src/core.mjs';
import { tempDir, makeRepo, testConfig, cleanup } from './helpers.mjs';

after(cleanup);
const windowsOnly = { skip: process.platform !== 'win32' ? 'Windows launch path' : false };

async function waitFor(path, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (existsSync(path)) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

test('the editor receives a folder path with spaces unchanged', windowsOnly, async () => {
  const root = tempDir('open-');
  mkdirSync(join(root, 'area'), { recursive: true });
  const repo = makeRepo(join(root, 'area'), 'my repo with spaces');
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  // A stand-in editor: writes the one argument it was given to a file next to itself.
  writeFileSync(join(bin, 'fakeeditor.cmd'), '@echo off\r\n>"%~dp0got.txt" echo %~1\r\n');
  const cfg = testConfig(root, { editorCommand: 'fakeeditor' });
  await runScan(cfg);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin};${oldPath}`;
  try {
    const result = openTarget(cfg, { id: 'area/my repo with spaces', target: 'editor' });
    assert.equal(result.ok, true);
    assert.ok(await waitFor(join(bin, 'got.txt')), 'the editor stand-in was started');
    assert.equal(readFileSync(join(bin, 'got.txt'), 'utf8').trim(), repo.replaceAll('/', '\\'));
  } finally {
    process.env.PATH = oldPath;
  }
});

test('a folder name cmd.exe could misread is refused for the editor, with a way forward', windowsOnly, async () => {
  const root = tempDir('open-');
  mkdirSync(join(root, 'area'), { recursive: true });
  makeRepo(join(root, 'area'), 'a&b');
  const cfg = testConfig(root);
  await runScan(cfg);
  const spawned = [];
  const result = openTarget(cfg, { id: 'area/a&b', target: 'editor' }, { spawnImpl: (...a) => { spawned.push(a); return { unref() {}, on() {} }; } });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'unsafe-path');
  assert.match(result.error.message, /Open the folder instead/);
  assert.equal(spawned.length, 0);
  // The folder and terminal routes never hand the name to a parser, so they still work.
  assert.equal(openTarget(cfg, { id: 'area/a&b', target: 'folder' }, { spawnImpl: (...a) => { spawned.push(a); return { unref() {}, on() {} }; } }).ok, true);
  const term = openTarget(cfg, { id: 'area/a&b', target: 'terminal' }, { spawnImpl: (cmd, args, opts) => { spawned.push([cmd, args, opts]); return { unref() {}, on() {} }; } });
  assert.equal(term.ok, true);
  assert.ok(!JSON.stringify(spawned.at(-1)[1]).includes('a&b'), 'the terminal gets the folder as its working directory, not as an argument');
});

test('a configured editor that is not a plain command name is refused', async () => {
  const root = tempDir('open-');
  mkdirSync(join(root, 'area'), { recursive: true });
  makeRepo(join(root, 'area'), 'plain');
  const cfg = testConfig(root, { editorCommand: 'code & calc' });
  await runScan(cfg);
  const result = openTarget(cfg, { id: 'area/plain', target: 'editor' }, { spawnImpl: () => { throw new Error('must not run'); } });
  assert.equal(result.error.code, 'invalid');
});

test('a folder that vanished since the last check is reported, not opened', async () => {
  const root = tempDir('open-');
  mkdirSync(join(root, 'area'), { recursive: true });
  makeRepo(join(root, 'area'), 'soon-gone');
  const cfg = testConfig(root);
  await runScan(cfg);
  const { rmSync } = await import('node:fs');
  rmSync(join(root, 'area', 'soon-gone'), { recursive: true, force: true });
  const result = openTarget(cfg, { id: 'area/soon-gone', target: 'folder' }, { spawnImpl: () => { throw new Error('must not run'); } });
  assert.equal(result.error.code, 'missing');
});
