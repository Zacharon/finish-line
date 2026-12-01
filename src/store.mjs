// The only thing Finish Line writes: the owner's own triage (focus, parked, a short note).
//
// One file holds both the state and its receipts, replaced atomically, so a receipt can never
// describe a change that did not land. The browser and the command line both go through
// applyCommands(); neither keeps its own copy.
import { readFileSync, writeFileSync, renameSync, mkdirSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const MAX_RECEIPTS = 500;
const MAX_NOTE = 500;
const TRIAGE_VALUES = new Set(['focus', 'parked', 'none']);

export function emptyState() {
  return { version: 1, repos: {}, receipts: [] };
}

export function readState(dataDir) {
  try {
    const state = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'));
    if (state && typeof state === 'object' && state.repos) return { ...emptyState(), ...state };
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // A damaged file is kept aside rather than overwritten, so nothing is lost silently.
      try { renameSync(join(dataDir, 'state.json'), join(dataDir, `state.damaged-${Date.now()}.json`)); } catch { /* nothing to move */ }
    }
  }
  return emptyState();
}

const hashPayload = cmd => createHash('sha1')
  .update(JSON.stringify([cmd.op, cmd.repoId, cmd.value ?? null, cmd.text ?? null, cmd.fingerprint ?? null]))
  .digest('hex').slice(0, 16);

/** Validate one command and work out its effect. Pure: returns the new entry or an error. */
export function evaluate(state, cmd, knownIds) {
  const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });
  if (!cmd || typeof cmd !== 'object') return fail('invalid', 'A command is required.');
  if (typeof cmd.repoId !== 'string' || !cmd.repoId) return fail('invalid', 'repoId is required.');
  if (knownIds && !knownIds.has(cmd.repoId)) {
    return fail('unknown-repo', `No repo with id "${cmd.repoId}" was found in the last check.`);
  }
  const current = state.repos[cmd.repoId] || { triage: null, note: '', rev: 0 };
  if (cmd.expectedRev !== undefined && cmd.expectedRev !== null && cmd.expectedRev !== current.rev) {
    return fail('conflict', 'This repo was changed somewhere else since you loaded it.', { current });
  }
  const next = { ...current };
  if (cmd.op === 'triage.set') {
    if (!TRIAGE_VALUES.has(cmd.value)) return fail('invalid', 'value must be focus, parked or none.');
    next.triage = cmd.value === 'none' ? null : cmd.value;
    if (next.triage === 'parked') {
      if (typeof cmd.fingerprint !== 'string' || !cmd.fingerprint) {
        return fail('invalid', 'Parking needs the fingerprint of the state being parked.');
      }
      next.parkedFingerprint = cmd.fingerprint;
      next.parkedAt = Date.now();
    } else {
      delete next.parkedFingerprint;
      delete next.parkedAt;
    }
  } else if (cmd.op === 'note.set') {
    if (typeof cmd.text !== 'string') return fail('invalid', 'text is required.');
    if (cmd.text.length > MAX_NOTE) return fail('invalid', `A note can be at most ${MAX_NOTE} characters.`);
    next.note = cmd.text.trim();
  } else {
    return fail('invalid', `Unknown operation "${cmd.op}".`);
  }
  next.rev = current.rev + 1;
  next.updatedAt = Date.now();
  return { ok: true, before: current, entry: next };
}

/**
 * Apply commands under a lock and commit state + receipts in one atomic replace.
 * Each command gets its own result; a failed command does not stop the others.
 */
export function applyCommands(dataDir, commands, { actor = 'cli', label = null, knownIds = null } = {}) {
  mkdirSync(dataDir, { recursive: true });
  const release = acquireLock(join(dataDir, 'state.lock'));
  try {
    const state = readState(dataDir);
    const results = [];
    let changed = false;
    for (const cmd of commands) {
      const payloadHash = hashPayload(cmd || {});
      if (cmd?.key) {
        const prior = state.receipts.find(r => r.key === cmd.key);
        if (prior) {
          // A retry after a lost response gets the original outcome, not a second effect.
          if (prior.payloadHash === payloadHash) {
            results.push({ ok: true, replayed: true, receipt: prior, entry: state.repos[prior.target] || null });
          } else {
            results.push({ ok: false, error: { code: 'key-mismatch', message: 'This retry key was already used for a different change.' } });
          }
          continue;
        }
      }
      const outcome = evaluate(state, cmd, knownIds);
      if (!outcome.ok) { results.push(outcome); continue; }
      const receipt = {
        id: randomUUID(), at: Date.now(), actor, label: label ? String(label).slice(0, 80) : null,
        op: cmd.op, target: cmd.repoId,
        input: cmd.op === 'note.set' ? { text: cmd.text.trim() } : { value: cmd.value },
        before: { triage: outcome.before.triage ?? null, note: outcome.before.note || '' },
        beforeRev: outcome.before.rev, afterRev: outcome.entry.rev, outcome: 'committed',
        key: cmd.key || null, payloadHash,
      };
      state.repos[cmd.repoId] = outcome.entry;
      state.receipts.push(receipt);
      changed = true;
      results.push({ ok: true, receipt, entry: outcome.entry });
    }
    if (changed) {
      if (state.receipts.length > MAX_RECEIPTS) state.receipts = state.receipts.slice(-MAX_RECEIPTS);
      const tmp = join(dataDir, `state.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify(state, null, 1));
      renameSync(tmp, join(dataDir, 'state.json'));
    }
    return results;
  } finally {
    release();
  }
}

/** Record an action that changes no triage but is still worth being able to look up (a fetch). */
export function recordReceipt(dataDir, { actor = 'cli', label = null, op, target, outcome, detail = null }) {
  mkdirSync(dataDir, { recursive: true });
  const release = acquireLock(join(dataDir, 'state.lock'));
  try {
    const state = readState(dataDir);
    const receipt = {
      id: randomUUID(), at: Date.now(), actor, label: label ? String(label).slice(0, 80) : null,
      op, target, input: {}, before: null, beforeRev: null, afterRev: null, outcome, detail, key: null, payloadHash: null,
    };
    state.receipts.push(receipt);
    if (state.receipts.length > MAX_RECEIPTS) state.receipts = state.receipts.slice(-MAX_RECEIPTS);
    const tmp = join(dataDir, `state.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(state, null, 1));
    renameSync(tmp, join(dataDir, 'state.json'));
    return receipt;
  } finally {
    release();
  }
}

function acquireLock(path) {
  const deadline = Date.now() + 4000;
  for (;;) {
    try {
      closeSync(openSync(path, 'wx'));
      return () => { try { unlinkSync(path); } catch { /* already gone */ } };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        // A lock left by a crashed process must not block the owner forever.
        if (Date.now() - statSync(path).mtimeMs > 5000) { unlinkSync(path); continue; }
      } catch { continue; }
      if (Date.now() > deadline) throw new Error('Another Finish Line process is writing right now. Try again.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    }
  }
}

/** Is this repo parked in exactly the state the owner parked it in? */
export function isParked(entry, repo) {
  return entry?.triage === 'parked' && entry.parkedFingerprint === repo.fingerprint;
}
export function changedSinceParked(entry, repo) {
  return entry?.triage === 'parked' && entry.parkedFingerprint !== repo.fingerprint;
}
