// Builds a synthetic workspace for screenshots and demos: made-up repos, one per stage.
// Usage: node scripts/demo-workspace.mjs <empty-folder>
// Then: FINISHLINE_CONFIG=<folder>/finishline.config.json FINISHLINE_DATA=<folder>/data node finishline.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const target = process.argv[2];
if (!target) { console.error('Usage: node scripts/demo-workspace.mjs <empty-folder>'); process.exit(2); }
const base = resolve(target).split(String.fromCharCode(92)).join('/');
if (existsSync(base) && readdirSync(base).length) { console.error(`${base} is not empty.`); process.exit(2); }
const root = `${base}/workspace`, remotes = `${base}/remotes`;
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Demo', GIT_AUTHOR_EMAIL: 'demo@example.invalid',
  GIT_COMMITTER_NAME: 'Demo', GIT_COMMITTER_EMAIL: 'demo@example.invalid' };
const git = (cwd, ...a) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...a], { cwd, env, stdio: 'pipe' });
const write = (dir, file, text) => { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), text); };
const commit = (dir, file, text, msg) => { write(dir, file, text); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', msg); };

function repo(path, { remote = true } = {}) {
  const dir = `${root}/${path}`, name = path.split('/').pop();
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  commit(dir, 'README.md', `# ${name}\n`, 'First commit');
  commit(dir, 'src/index.js', `export const name = '${name}';\n`, 'Add the entry point');
  if (remote) {
    const bare = `${remotes}/${name}.git`;
    mkdirSync(bare, { recursive: true });
    git(bare, 'init', '-q', '--bare');
    git(dir, 'remote', 'add', 'origin', bare);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    git(dir, 'remote', 'set-head', 'origin', 'main');
    // Display a GitHub-style owner/name; pushes already recorded the remote-tracking refs.
    git(dir, 'remote', 'set-url', 'origin', `https://github.com/demo-org/${name}.git`);
  }
  return dir;
}

let d = repo('10_Apps/storefront');
write(d, 'src/index.js', "export const name = 'storefront';\nexport const cart = [];\n");
write(d, 'src/checkout.js', 'export function total(items) { return items.reduce((a, b) => a + b.price, 0); }\n');
write(d, 'styles/site.css', 'body { margin: 0; }\n');

d = repo('10_Apps/invoice-api');
commit(d, 'src/pdf.js', 'export const pdf = () => null;\n', 'Render invoices as PDF');
commit(d, 'src/tax.js', 'export const rate = 0.05;\n', 'Add a tax rate setting');

d = repo('20_Tools/release-notes');
git(d, 'checkout', '-q', '-b', 'feature/group-by-label');
commit(d, 'src/group.js', 'export const group = x => x;\n', 'Group entries by label');
const bare = `${remotes}/release-notes.git`;
git(d, 'push', '-q', bare, 'feature/group-by-label:refs/heads/feature/group-by-label');
git(d, 'update-ref', 'refs/remotes/origin/feature/group-by-label', 'HEAD');
git(d, 'branch', '-q', '--set-upstream-to=origin/feature/group-by-label');
git(d, 'checkout', '-q', 'main');

repo('20_Tools/lint-presets');
repo('30_Experiments/map-tiles');
d = repo('30_Experiments/sketchbook', { remote: false });
commit(d, 'notes.md', '# ideas\n', 'Keep a list of ideas');

write(root, 'NOW.md', '# Now\n\nFinish the checkout total in storefront, then push the invoice PDF work.\n');
writeFileSync(`${base}/finishline.config.json`, JSON.stringify({
  root: './workspace', myOwners: ['demo-org'], notes: [{ label: 'Now', path: 'NOW.md' }], port: 47571,
}, null, 2) + '\n');
console.log(`Demo workspace ready in ${base}`);
console.log(`Config: ${base}/finishline.config.json`);
