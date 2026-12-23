// Test helpers: throwaway git repositories that never see the developer's own git config.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'finishline-test-')));
const emptyConfig = join(scratch, 'gitconfig');
writeFileSync(emptyConfig, '');
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
});

export const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function tempDir(prefix = 'case-') {
  return mkdtempSync(join(scratch, prefix)).replaceAll('\\', '/');
}

export function write(dir, file, text) {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
}

export function commit(dir, file, text, message = `add ${file}`) {
  write(dir, file, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

/** A repo with one commit; optionally with a bare "origin" it has been pushed to. */
export function makeRepo(root, name, { remote = false } = {}) {
  const dir = join(root, name).replaceAll('\\', '/');
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  commit(dir, 'README.md', `# ${name}\n`, 'first commit');
  if (remote) {
    const bare = join(root, '.remotes', `${name}.git`);
    mkdirSync(bare, { recursive: true });
    git(bare, 'init', '-q', '--bare');
    git(dir, 'remote', 'add', 'origin', bare);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
  }
  return dir;
}

export function testConfig(root, extra = {}) {
  return {
    root: root.replaceAll('\\', '/'), maxDepth: 4, skipDirs: ['node_modules', '.remotes', '.git'], domains: {}, myOwners: [],
    notes: [], stateNotes: null, copies: [], editorCommand: 'code', port: 0, staleMinutes: 10,
    gitConcurrency: 6, gitTimeoutMs: 30000, dataDir: join(root, '.finishline-data'), configError: null, ...extra,
  };
}

/** Every file under a directory with its size, to prove a scan left a repo untouched. */
export function listing(dir) {
  const out = [];
  const walk = d => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${p.slice(dir.length)}:${statSync(p).size}`);
    }
  };
  walk(dir);
  return out.sort();
}

export function cleanup() {
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
}
