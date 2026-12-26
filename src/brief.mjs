// Wording shared by the browser and the command line, so both describe a repo the same way.
// No Node imports here: the browser loads this file as-is.

export const STAGE_LABEL = {
  unsaved: 'Not saved',
  local: 'Not pushed',
  pushed: 'Not merged',
  done: 'Across the line',
  unreadable: "Couldn't read",
};

export const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString('en-US')} ${n === 1 ? one : many}`;

export function age(at, now = Date.now()) {
  if (!at) return 'unknown';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 90) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 60) return `${d} days ago`;
  const mo = Math.round(d / 30.4);
  if (mo < 24) return `${mo} months ago`;
  return `${Math.round(d / 365)} years ago`;
}

/** One line per stage where work is sitting. Used in rows, the brief and the agent prompt. */
export function stageLines(repo, now = Date.now()) {
  const s = repo.summary;
  const lines = [];
  if (s.stage === 'unreadable' && !s.incomplete) {
    lines.push({ stage: 'unreadable', text: repo.error?.message || 'git could not read this repo.' });
    return lines;
  }
  if (s.incomplete) lines.push({ stage: 'unreadable', text: `Not fully checked. ${s.incomplete}`.replace(/\.$/, '') });
  if (s.unsaved) {
    const where = s.unsaved.checkouts > 1 ? ` across ${plural(s.unsaved.checkouts, 'checkout')}` : '';
    const extra = s.unsaved.conflicts ? `, ${plural(s.unsaved.conflicts, 'conflict')}` : '';
    const op = s.unsaved.operations.length ? `, ${s.unsaved.operations[0]} in progress` : '';
    lines.push({
      stage: 'unsaved', at: s.unsaved.newestAt,
      text: `${plural(s.unsaved.files, 'changed file')}${where} not in any commit${extra}${op}; last touched ${age(s.unsaved.newestAt, now)}`,
    });
  }
  if (s.local?.kind === 'unpushed') {
    // Branches that share the same unpushed commits would make "1 commit on 4 branches" read oddly.
    const commits = s.local.commits >= s.local.branches ? `${plural(s.local.commits, 'commit')}${s.local.capped ? '+' : ''} on ` : '';
    lines.push({
      stage: 'local', at: s.local.newestAt,
      text: `${commits}${plural(s.local.branches, 'branch', 'branches')} not on any remote; newest ${age(s.local.newestAt, now)}`,
    });
  } else if (s.local?.kind === 'no-remote') {
    lines.push({
      stage: 'local', at: s.local.newestAt,
      text: `No remote: ${plural(s.local.commits, 'commit')} exist only on this PC; newest ${age(s.local.newestAt, now)}`,
    });
  }
  if (s.pushed?.unknown) {
    lines.push({
      stage: 'pushed', at: s.pushed.newestAt,
      text: 'Pushed, but whether it is merged cannot be told: this clone does not record the remote\'s default branch',
    });
  } else if (s.pushed) {
    lines.push({
      stage: 'pushed', at: s.pushed.newestAt,
      text: `${plural(s.pushed.branches, 'branch', 'branches')} pushed but not in ${repo.base || 'the default branch'}; newest ${age(s.pushed.newestAt, now)}`,
    });
  }
  return lines;
}

/** A ready-to-paste handoff for a coding agent, built only from what git reported. */
export function agentPrompt(repo, now = Date.now()) {
  const s = repo.summary;
  const out = [`Repository: ${repo.path}`, ''];
  if (s.stage === 'unreadable') {
    out.push(`git cannot fully read this repository: ${repo.error?.message || s.incomplete}`, 'Find out why and tell me before changing anything.');
    return out.join('\n');
  }
  out.push('What git shows right now (not from any status note):');
  const list = (items, limit) => items.slice(0, limit).join(', ') + (items.length > limit ? `, and ${items.length - limit} more` : '');
  for (const line of stageLines(repo, now)) {
    out.push(`- ${line.text}.`);
    if (line.stage === 'unsaved') {
      const dirty = repo.checkouts.filter(c => !c.error && c.changed > 0).sort((a, b) => (b.newestChangeAt || 0) - (a.newestChangeAt || 0));
      for (const c of dirty.slice(0, 6)) {
        const files = c.files.slice(0, 5).map(f => f.path).join(', ');
        out.push(`    ${c.path} (on ${c.branch || 'a detached commit'}): ${files}${c.changed > 5 ? `, and ${c.changed - 5} more` : ''}`);
      }
      if (dirty.length > 6) out.push(`    and ${dirty.length - 6} more checkouts with changes`);
    }
    if (line.stage === 'local' && s.local.kind === 'unpushed') {
      out.push(`    Branches not on a remote: ${list(repo.branches.filter(b => b.unpushedTip && b.landed !== true).map(b => b.name), 8)}`);
    }
    if (line.stage === 'pushed' && !s.pushed.unknown) {
      out.push(`    Branches pushed but not merged: ${list(repo.branches.filter(b => !b.unpushedTip && b.baseAhead > 0 && b.landed !== true).map(b => b.name), 8)}`);
    }
  }
  if (s.behind) out.push(`- The main checkout is ${plural(s.behind.by, 'commit')} behind ${s.behind.of}.`);
  if (s.landed) out.push(`- ${plural(s.landed, 'local branch', 'local branches')} already fully contained in ${repo.base}.`);
  out.push(
    '',
    'Task: work out what each piece of unfinished work is and whether it is still wanted. For work worth keeping,',
    'finish and verify it, then commit it. Tell me what you kept, what looks abandoned and why.',
    'Do not push, merge, delete branches or remove worktrees without my go-ahead.',
  );
  return out.join('\n');
}

/** One receipt in words: what was changed. */
export function describeReceipt(r) {
  if (r.op === 'note.set') return r.input.text ? `set the note to "${r.input.text}"` : 'cleared the note';
  if (r.op === 'repo.fetch') return r.outcome === 'committed' ? 'fetched from the remote' : `tried to fetch and failed: ${r.detail || 'unknown error'}`;
  if (r.op === 'triage.set') {
    const from = r.before?.triage || 'none';
    const to = r.input.value;
    if (to === 'focus') return 'focused it';
    if (to === 'parked') return from === 'parked' ? 'parked it again' : 'parked it';
    return from === 'focus' ? 'stopped focusing it' : from === 'parked' ? 'unparked it' : 'cleared its triage';
  }
  return r.op;
}

/**
 * The headline as parts, so the page can colour each number like its column.
 * Each repo is counted once, at the earliest stage where it still has work.
 */
export function headlineParts(totals) {
  const parts = [];
  // The first clause names the subject ("33 repos have ..."); later clauses lean on it ("9 more have ...").
  const add = (stage, count, have, rest, laterPrefix = '') => {
    if (!count) return;
    const verb = have ? (count === 1 ? 'has' : 'have') : (count === 1 ? 'is' : 'are');
    const subject = parts.length === 0 ? (count === 1 ? 'repo ' : 'repos ') : laterPrefix;
    parts.push({ stage, count, text: `${subject}${verb} ${rest}` });
  };
  add('unsaved', totals.unsaved, true, 'changes not saved in a commit');
  add('local', totals.local, true, 'commits that never left this PC', 'more ');
  add('local', totals.noRemote, true, 'no remote at all');
  add('pushed', totals.pushed, false, 'pushed and waiting on a merge');
  return parts;
}

/** The headline: the whole workspace in one sentence. */
export function headline(totals) {
  if (totals.repos === 0) return 'No repositories found yet.';
  const parts = headlineParts(totals);
  const text = parts.map(p => `${p.count} ${p.text}`).join(', ').replace(/, ([^,]*)$/, ' and $1');
  const sentences = text ? [`${text}.`] : [];
  if (totals.unreadable) sentences.push(`${plural(totals.unreadable, 'repo')} could not be read.`);
  if (totals.parked) {
    sentences.push(`${plural(totals.parked, 'repo')} ${totals.parked === 1 ? 'is' : 'are'} parked.`);
    if (totals.done) sentences.push(`${plural(totals.done, 'repo')} ${totals.done === 1 ? 'is' : 'are'} complete.`);
  }
  return sentences.join(' ') || 'Everything is saved, pushed and merged.';
}
