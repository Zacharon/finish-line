// Find git checkouts under the root without walking into them.
import { readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readGitPointer } from './git.mjs';

export const norm = p => String(p).replaceAll('\\', '/').replace(/\/+$/, '');
export const pathKey = p => norm(p).toLowerCase();

export function relTo(root, path) {
  const r = norm(root), p = norm(path);
  return p.toLowerCase().startsWith(r.toLowerCase() + '/') ? p.slice(r.length + 1) : null;
}

/**
 * Returns { repos: [{ dir, gitDir }], linked: [{ dir, main }] }.
 * A folder with a `.git` directory is a repo. A folder with a `.git` file is a linked worktree of
 * another repo (or a submodule, which belongs to its parent and is ignored here).
 */
export function discover(cfg) {
  const skip = new Set(cfg.skipDirs.map(s => s.toLowerCase()));
  const repos = new Map();
  const linked = [];

  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const dotGit = entries.find(e => e.name === '.git');
    if (dotGit) {
      if (dotGit.isDirectory()) {
        repos.set(pathKey(dir), { dir: norm(dir), gitDir: norm(join(dir, '.git')) });
      } else {
        const pointer = readGitPointer(join(dir, '.git'));
        if (pointer?.kind === 'worktree') linked.push({ dir: norm(dir), main: norm(pointer.main) });
        else if (pointer?.kind === 'separate') repos.set(pathKey(dir), { dir: norm(dir), gitDir: pointer.gitdir });
      }
      return; // a checkout's contents are git's business, not ours
    }
    if (depth <= 0) return;
    for (const e of entries) {
      if (!e.isDirectory() || skip.has(e.name.toLowerCase())) continue;
      walk(join(dir, e.name), depth - 1);
    }
  };
  walk(cfg.root, cfg.maxDepth);

  // A worktree whose main repo sits outside the walk (too deep, or outside the root) still deserves a row.
  for (const l of linked) {
    if (repos.has(pathKey(l.main))) continue;
    const gitDir = join(l.main, '.git');
    try {
      if (existsSync(gitDir) && statSync(gitDir).isDirectory()) {
        repos.set(pathKey(l.main), { dir: l.main, gitDir: norm(gitDir) });
      }
    } catch { /* main repo is gone; the worktree is reported as an orphan */ }
  }
  return { repos: [...repos.values()], linked };
}
