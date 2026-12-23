// Configuration: where to look, what to skip, and where this tool keeps its own small state.
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { dirname, resolve, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = '1.0.0';

const DEFAULTS = {
  // Folder to scan, relative to the config file. Default: the folder two levels above this tool.
  root: '../..',
  maxDepth: 5,
  // Never descended into. A repo's own contents are never walked either.
  skipDirs: ['node_modules', '.venv', 'venv', '__pycache__', '.next', '.vinext', '.wrangler', 'dist', 'build',
    '90_Archive', '_backups', '.claude', '.git'],
  // Display names for top-level folders. Anything not listed is derived from the folder name.
  domains: {},
  // GitHub owners that count as "mine". Empty = infer the most common owner among origin remotes.
  myOwners: [],
  // Owner-written notes shown beside the evidence, with their age. Paths are relative to root.
  notes: [],
  // Folder of per-project state notes; a repo is linked to the subfolder with the same name.
  stateNotes: null,
  editorCommand: 'code',
  port: 47470,
  staleMinutes: 10,
  gitConcurrency: 10,
  gitTimeoutMs: 30000,
};

/**
 * git reports worktrees by their real path. If the root is a link or a Windows short name (RUNNER~1), the two never
 * match: worktrees show up twice, and one that cannot be read is missed.
 */
function realFolder(path) {
  try { return realpathSync.native(path); } catch { return path; } // a missing folder is reported later, by the name you gave
}

export function loadConfig(explicitPath) {
  const path = explicitPath || process.env.FINISHLINE_CONFIG || join(APP_DIR, 'finishline.config.json');
  let user = {};
  let configError = null;
  if (existsSync(path)) {
    try {
      user = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      // A broken config must not silently fall back to scanning somewhere unexpected.
      configError = `Could not read ${path}: ${err.message}`;
    }
  }
  const cfg = { ...DEFAULTS, ...user };
  const base = dirname(path);
  cfg.configPath = path;
  cfg.configError = configError;
  cfg.root = realFolder(resolve(base, cfg.root)).replaceAll('\\', '/');
  cfg.dataDir = resolve(process.env.FINISHLINE_DATA || join(APP_DIR, 'data'));
  cfg.notes = (cfg.notes || []).map(n => ({ ...n, abs: isAbsolute(n.path) ? n.path : join(cfg.root, n.path) }));
  if (cfg.stateNotes?.dir) {
    cfg.stateNotes = { files: ['PROJECT_STATE.md', 'NEXT_ACTIONS.md'], ...cfg.stateNotes };
    cfg.stateNotes.abs = isAbsolute(cfg.stateNotes.dir) ? cfg.stateNotes.dir : join(cfg.root, cfg.stateNotes.dir);
  }
  return cfg;
}

/** "10_Business" -> "Business", "_worktrees" -> "Worktrees". */
export function domainLabel(segment, overrides = {}) {
  if (overrides[segment]) return overrides[segment];
  const cleaned = segment.replace(/^[\d_]+/, '').replaceAll('_', ' ').trim() || segment;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
