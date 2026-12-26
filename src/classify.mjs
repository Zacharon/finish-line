// Pure rules: given what git reported about a repo, where does its work stand?
//
// Work moves through three stages before it is done:
//   unsaved  - changed files that are not in any commit
//   local    - commits that exist only on this PC (not on any remote), or a repo with no remote at all
//   pushed   - a branch that is on a remote but is not part of the default branch yet
// A repo's stage is the earliest stage where it still has work sitting.
import { createHash } from 'node:crypto';

export const STAGES = ['unsaved', 'local', 'pushed', 'done'];

export function classify(repo) {
  if (repo.error) {
    return {
      stage: 'unreadable', incomplete: null, baseUncertain: false,
      unsaved: null, local: null, pushed: null,
      landed: 0, stashes: 0, unreadable: repo.checkouts.length, missingWorktrees: repo.missingWorktrees || 0,
      behind: null, activityAt: null,
    };
  }
  const readable = repo.checkouts.filter(c => !c.error);
  const dirty = readable.filter(c => c.changed > 0 || c.operation);
  const max = values => values.reduce((m, v) => (v && v > m ? v : m), 0) || null;

  const unsaved = dirty.length === 0 ? null : {
    files: dirty.reduce((n, c) => n + c.changed, 0),
    checkouts: dirty.length,
    conflicts: dirty.reduce((n, c) => n + c.conflicted, 0),
    operations: dirty.filter(c => c.operation).map(c => c.operation),
    newestAt: max(dirty.map(c => c.newestChangeAt)),
  };

  const open = repo.branches.filter(b => b.landed !== true);
  let local = null;
  if (!repo.hasRemote) {
    if (repo.commitCount > 0) {
      local = { kind: 'no-remote', commits: repo.commitCount, branches: repo.branchCount, newestAt: repo.newestTipAt || null };
    }
  } else {
    const stuck = open.filter(b => b.unpushedTip);
    if (stuck.length > 0) {
      local = {
        kind: 'unpushed',
        commits: stuck.reduce((n, b) => n + (b.unpushedCount || 0), 0),
        capped: !!repo.unpushedCapped,
        branches: stuck.length,
        newestAt: max(stuck.map(b => b.tipAt)),
      };
    }
  }

  const waiting = repo.hasRemote ? open.filter(b => !b.unpushedTip && (b.baseAhead || 0) > 0) : [];
  let pushed = waiting.length === 0 ? null : {
    branches: waiting.length,
    newestAt: max(waiting.map(b => b.tipAt)),
  };
  // Without knowing the remote's default branch, "nothing is waiting on a merge" cannot be
  // claimed. Say that the answer is unknown instead of letting the repo pass as finished.
  const hasWork = repo.branchCount > 0 || repo.branches.length > 0;
  if (repo.hasRemote && repo.baseUncertain && !pushed && hasWork) {
    pushed = { branches: 0, unknown: true, newestAt: repo.newestTipAt || null };
  }

  const main = repo.checkouts.find(c => c.main);
  const headBranch = main && repo.branches.find(b => b.name === main.branch);
  let behind = null;
  if (main && !main.error) {
    if (main.behind > 0 && main.upstream) behind = { by: main.behind, of: main.upstream };
    else if (headBranch?.baseBehind > 0 && repo.base) behind = { by: headBranch.baseBehind, of: repo.base };
  }

  let stage = unsaved ? 'unsaved' : local ? 'local' : pushed ? 'pushed' : 'done';
  // If git failed to answer part of the question, "done" is not a conclusion that can be drawn.
  if (repo.incomplete && stage === 'done') stage = 'unreadable';
  return {
    stage,
    incomplete: repo.incomplete || null,
    baseUncertain: !!(repo.hasRemote && repo.baseUncertain),
    unsaved, local, pushed,
    landed: repo.branches.filter(b => b.landed === true).length,
    stashes: readable.reduce((n, c) => n + (c.stash || 0), 0),
    unreadable: repo.checkouts.filter(c => c.error).length,
    missingWorktrees: repo.missingWorktrees || 0,
    behind,
    activityAt: max([unsaved?.newestAt, repo.newestTipAt]),
  };
}

/**
 * A short hash of everything that would change if someone worked in the repo: every branch tip
 * and every checkout's dirty state. Parking records it, so a parked repo that changes can say so.
 */
export function fingerprint(allRefs, checkouts) {
  const h = createHash('sha1');
  for (const r of [...allRefs].sort((a, b) => (a.refname < b.refname ? -1 : 1))) h.update(`${r.refname}=${r.oid}\n`);
  for (const c of [...checkouts].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    h.update(`${c.path}|${c.oid || ''}|${c.changed || 0}|${c.newestChangeAt || 0}|${c.operation || ''}|${c.error?.code || ''}\n`);
    if (c.changeDigest) h.update(c.changeDigest);
    else if (c.files?.length) h.update(JSON.stringify(c.files.map(f => [f.path, f.kind]).sort()));
  }
  return h.digest('hex').slice(0, 16);
}

/** Totals for the headline sentence and for `finishline brief`. */
export function summarize(repos, triage = {}) {
  const totals = { repos: repos.length, unsaved: 0, local: 0, noRemote: 0, pushed: 0, done: 0, unreadable: 0, parked: 0, checkouts: 0 };
  let oldestUnsaved = null;
  for (const r of repos) {
    totals.checkouts += r.checkouts.length;
    const t = triage[r.id];
    if (t?.triage === 'parked' && t.parkedFingerprint === r.fingerprint) { totals.parked++; continue; }
    const s = r.summary;
    if (s.stage === 'unreadable') totals.unreadable++;
    else if (s.stage === 'unsaved') totals.unsaved++;
    else if (s.stage === 'local') { if (s.local.kind === 'no-remote') totals.noRemote++; else totals.local++; }
    else if (s.stage === 'pushed') totals.pushed++;
    else totals.done++;
    if (s.unsaved?.newestAt && (!oldestUnsaved || s.unsaved.newestAt < oldestUnsaved.at)) {
      oldestUnsaved = { at: s.unsaved.newestAt, id: r.id, name: r.name };
    }
  }
  return { ...totals, oldestUnsaved };
}
