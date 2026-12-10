// Finish Line page. Draws what the local server reports and sends the owner's few commands back.
import { agentPrompt, headlineParts, stageLines, describeReceipt, age, plural } from '/shared/brief.mjs';

const $ = id => document.getElementById(id);
const token = document.querySelector('meta[name="fl-token"]').content;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => Number(n).toLocaleString('en-US');
const icon = name => `<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`;

const PREFS_KEY = 'finishline.prefs';
const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; } })();
const state = {
  view: null,
  tab: prefs.tab || 'open',
  domain: prefs.domain || 'all',
  sort: prefs.sort || 'stage',
  stage: null,          // column filter: only repos with work sitting at this stage
  q: '',
  openId: null,
  selId: null,
  more: new Set(),      // which "show more" lists are expanded
  scanning: false,
  progress: null,
  offline: false,
};
const savePrefs = () => {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ tab: state.tab, domain: state.domain, sort: state.sort })); } catch { /* private mode */ }
};

// ---------- talking to the server ----------

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-finishline-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    setOffline(true);
    throw err;
  }
  setOffline(false);
  if (res.status === 401) {
    // The server was restarted and this page holds an old token. One reload picks up the new one.
    if (!sessionStorage.getItem('fl-reloaded')) { sessionStorage.setItem('fl-reloaded', '1'); location.reload(); }
    throw new Error('stale page');
  }
  sessionStorage.removeItem('fl-reloaded');
  return res.json();
}

function setOffline(offline) {
  if (state.offline === offline) return;
  state.offline = offline;
  const banner = $('banner');
  // With nothing on screen yet, the page itself says Finish Line is not running.
  banner.hidden = !offline || !state.view;
  if (offline) {
    banner.innerHTML = `<p class="banner-text"><strong>Finish Line has stopped.</strong> This is the last check it made. Double-click
      <code>Finish Line.cmd</code> or run <code>node finishline.mjs</code> to start it again.</p><button class="btn" data-act="retry">Try again</button>`;
  }
}

function showDown() {
  document.body.dataset.mode = 'down';
  $('headline').textContent = 'Finish Line is not running.';
  $('breakdown').textContent = '';
  $('nextup').hidden = true;
  $('checked').textContent = 'Not running';
  $('refresh').disabled = true;
  $('subline').innerHTML = 'Start it by double-clicking <code>Finish Line.cmd</code>, then try again.<br><button class="btn btn-primary" data-act="retry">Try again</button>';
}

const retry = () => load().catch(() => {
  if (!state.view) showDown();
  toast('Finish Line is still not running.', { error: true });
});

async function load() {
  const view = await api('/api/view');
  state.view = view;
  if (state.openId && !view.repos.some(r => r.id === state.openId)) state.openId = null;
  render();
  if (view.scanning || !view.scannedAt || isStale()) refresh();
}

const isStale = () => !!state.view?.scannedAt && Date.now() - state.view.scannedAt > state.view.staleMinutes * 60000;

async function refresh() {
  if (state.scanning) return;
  state.scanning = true;
  state.progress = { done: 0, total: 0 };
  renderTop();
  renderLead(); // the first-run headline depends on whether a check is running
  renderEmpty();
  let failed = false;
  state.scanDone = false; // set when the server reports the check finished, so a later page-data failure is not read as a failed check
  try {
    const res = await fetch('/api/scan', { method: 'POST', headers: { 'x-finishline-token': token, 'content-type': 'application/json' }, body: '{}' });
    if (!res.ok || !res.body) throw new Error('The check could not start.');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let failure = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.type === 'progress') { state.progress = ev; renderTop(); renderEmpty(); }
        if (ev.type === 'error') failure = ev.message;
        if (ev.type === 'done') state.scanDone = true;
      }
    }
    if (failure) throw new Error(failure);
    setOffline(false);
  } catch (err) {
    failed = true;
    if (err instanceof TypeError) setOffline(true);
    else toast(`The check failed: ${err.message}`, { error: true });
  } finally {
    state.scanning = false;
    state.progress = null;
  }
  // Show a failed first check at once rather than after the view request below answers.
  if (failed) { renderTop(); renderLead(); renderEmpty(); }
  try { state.view = await api('/api/view'); } catch { /* offline banner already says so */ }
  render();
}

// ---------- deciding what to show ----------

const triageOf = id => state.view.triage[id] || { triage: null, note: '', rev: 0, parked: false, changedSinceParked: false };
const hasStage = (r, stage) => !!r.summary[stage];

function tabOf(r) {
  if (r.copy) return 'copies';
  if (triageOf(r.id).parked) return 'parked';
  return r.summary.stage === 'done' ? 'done' : 'open';
}

const STAGE_ORDER = { unreadable: 0, unsaved: 1, local: 2, pushed: 3, done: 4 };
function stageRank(r) {
  const s = r.summary;
  return STAGE_ORDER[s.stage] + (s.stage === 'local' && s.local.kind === 'no-remote' ? 0.5 : 0);
}

function matchingRepos({ anyStage = false } = {}) {
  if (!state.view) return [];
  const q = state.q.trim().toLowerCase();
  let rows = state.view.repos.filter(r => tabOf(r) === state.tab);
  if (state.domain !== 'all') rows = rows.filter(r => r.domain === state.domain);
  if (state.stage && !anyStage) rows = rows.filter(r => hasStage(r, state.stage));
  if (q) rows = rows.filter(r => `${r.id} ${r.remotes.map(x => x.label).join(' ')} ${triageOf(r.id).note}`.toLowerCase().includes(q));
  return rows;
}

function sortRepos(rows) {
  const focus = r => (triageOf(r.id).triage === 'focus' ? 0 : 1);
  const act = r => r.summary.activityAt || 0;
  const by = {
    stage: (a, b) => stageRank(a) - stageRank(b) || act(b) - act(a),
    recent: (a, b) => act(b) - act(a),
    oldest: (a, b) => act(a) - act(b),
    name: (a, b) => a.name.localeCompare(b.name),
  }[state.sort];
  return rows.sort((a, b) => focus(a) - focus(b) || by(a, b) || a.id.localeCompare(b.id));
}

const visibleRepos = () => sortRepos(matchingRepos());

// ---------- drawing ----------

function render() {
  if (!state.view) return;
  // "none" hides the board, so only use it when there is nothing on the board to show, orphan warnings included.
  document.body.dataset.mode = !state.view.scannedAt ? 'first' : state.view.repos.length === 0 && !(state.view.orphans || []).length ? 'none' : 'ready';
  renderTop();
  renderLead();
  renderControls();
  renderList();
  renderNotes();
}

function renderTop() {
  const v = state.view;
  if (!v) return;
  $('root').textContent = v.root;
  const checked = $('checked');
  const button = $('refresh');
  const bar = $('progress');
  document.body.classList.toggle('is-scanning', !!state.scanning);
  if (state.scanning) {
    const p = state.progress;
    // The first check shows its progress in the page itself.
    checked.textContent = !v.scannedAt ? '' : p?.total ? `Checking ${p.done} of ${p.total} repos…` : 'Finding repos…';
    checked.classList.remove('stale');
    button.disabled = true;
    $('refresh-label').textContent = 'Checking…';
    bar.hidden = false;
    $('progress-bar').style.width = p?.total ? `${Math.round((p.done / p.total) * 100)}%` : '4%';
  } else {
    checked.textContent = v.scannedAt ? `Checked ${age(v.scannedAt)}${isStale() ? ', out of date' : ''}` : 'Not checked yet';
    checked.classList.toggle('stale', isStale());
    button.disabled = false;
    $('refresh-label').textContent = 'Check again';
    bar.hidden = true;
  }
}

function renderLead() {
  const v = state.view;
  const t = v.totals;
  const head = $('headline');
  const breakdown = $('breakdown');
  const next = $('nextup');
  const sub = $('subline');
  breakdown.textContent = '';
  next.hidden = true;
  if (!v.scannedAt && !state.scanning && state.scanDone) {
    head.textContent = 'The check finished, but its results did not load.';
    sub.textContent = 'Reload the page to see them.';
    return;
  }
  if (!v.scannedAt && !state.scanning) {
    head.textContent = 'The first check did not finish.';
    sub.textContent = 'No results were saved. Run the check again to see where your work stands.';
    return;
  }
  if (!v.scannedAt) {
    head.textContent = 'Reading your repositories for the first time.';
    sub.textContent = 'This can take up to a minute. After that the page opens instantly and re-checks in the background.';
    return;
  }
  if (t.repos === 0) {
    head.textContent = 'No git repositories were found here.';
    sub.innerHTML = `Finish Line looked under <code>${esc(v.root)}</code>. Change <code>root</code> in <code>finishline.config.json</code> if that is the wrong folder.`;
    return;
  }
  const parts = headlineParts(t);
  const unfinished = t.unsaved + t.local + t.noRemote + t.pushed + t.unreadable;
  if (unfinished === 0) {
    head.textContent = 'Everything is saved, pushed and merged.';
  } else if (parts.length === 0) {
    head.textContent = `${plural(t.unreadable, 'repo')} could not be read.`;
    breakdown.textContent = 'Everything else is across the line.';
  } else {
    head.textContent = `${plural(unfinished, 'repo')} ${unfinished === 1 ? 'is' : 'are'} not finished.`;
    const text = parts.map(p => `<b class="num s-${p.stage}">${num(p.count)}</b> ${esc(p.text)}`);
    if (t.unreadable) text.push(`<b class="num s-unsaved">${num(t.unreadable)}</b> could not be read`);
    const last = text.pop();
    breakdown.innerHTML = (text.length ? `${text.join(', ')} and ${last}` : last) + '.';
  }

  const top = sortRepos(v.repos.filter(r => tabOf(r) === 'open'))[0];
  if (top) {
    const why = stageLines(top)[0]?.text;
    next.innerHTML = `<p class="nextup-text"><span class="nextup-label">Top of your list</span><span class="nextup-name">${breakable(top.name)}</span>${why ? ` <span class="nextup-why">${esc(why)}.</span>` : ''}</p>
      <button class="btn btn-primary" data-act="jump" data-id="${esc(top.id)}">Open<span class="visually-hidden"> ${esc(top.name)}</span></button>`;
    next.hidden = false;
  }

  const across = t.done ? `${num(t.done)} ${t.done === 1 ? 'is' : 'are'} across the line` : '';
  const parked = t.parked ? `${num(t.parked)} ${t.parked === 1 ? 'is' : 'are'} parked` : '';
  let text = `${plural(t.repos, 'repo')} and ${plural(t.checkouts, 'checkout')} under ${esc(v.root)}.`;
  if (across || parked) text += ` ${[across, parked].filter(Boolean).join(' and ')}.`;
  if (t.oldestUnsaved && Date.now() - t.oldestUnsaved.at > 3 * 86400000) {
    text += ` The unsaved work left longest is in <a href="#" data-act="jump" data-id="${esc(t.oldestUnsaved.id)}">${breakable(t.oldestUnsaved.name)}</a>, last touched ${age(t.oldestUnsaved.at)}.`;
  }
  if (v.configError) text += `<span class="config-error">${icon('triangle-alert')}<span>${esc(v.configError)}</span></span>`;
  sub.innerHTML = text;
}

function renderControls() {
  const v = state.view;
  const was = document.activeElement?.dataset || {};
  const counts = { open: 0, done: 0, parked: 0, copies: 0 };
  for (const r of v.repos) counts[tabOf(r)]++;
  const tabs = [['open', 'Unfinished'], ['done', 'Across the line'], ['parked', 'Parked'], ['copies', 'Evidence copies']];
  if (counts[state.tab] === 0 && state.tab !== 'open') state.tab = 'open';
  $('tabs').innerHTML = tabs.filter(([k]) => k === 'open' || counts[k] > 0).map(([k, label]) =>
    `<button class="tab" aria-pressed="${state.tab === k}" data-act="tab" data-tab="${k}">${label}<span class="count">${counts[k]}</span></button>`).join('');

  const domains = new Map();
  for (const r of v.repos) if (tabOf(r) === state.tab) domains.set(r.domain, (domains.get(r.domain) || 0) + 1);
  if (state.domain !== 'all' && !domains.has(state.domain)) state.domain = 'all';
  $('domain').innerHTML = `<option value="all">All areas</option>` + [...domains.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([d, n]) => `<option value="${esc(d)}"${state.domain === d ? ' selected' : ''}>${esc(d)} (${n})</option>`).join('');
  $('sort').value = state.sort;

  // Each column heading says how many repos clicking it will show.
  const pool = matchingRepos({ anyStage: true });
  const stageBtn = (key, label) =>
    `<button class="stage-filter s-${key}" data-act="stage" data-stage="${key}" aria-pressed="${state.stage === key}" title="Show only repos with work here">${label}<span class="count">${pool.filter(r => hasStage(r, key)).length}</span></button>`;
  $('track-head').innerHTML = `<span class="h-name">Repo</span>${stageBtn('unsaved', 'Not saved')}${stageBtn('local', 'Not pushed')}${stageBtn('pushed', 'Not merged')}<span class="finish" title="The finish line: merged into the default branch"></span><span class="h-after">Last touched</span>`;

  // Redrawing replaces these buttons, so keyboard focus has to be put back.
  if (was.act === 'tab') document.querySelector(`[data-act="tab"][data-tab="${was.tab}"]`)?.focus({ preventScroll: true });
  if (was.act === 'stage') document.querySelector(`[data-act="stage"][data-stage="${was.stage}"]`)?.focus({ preventScroll: true });
}

function kindLabel(r) {
  if (r.kind === 'local') return 'no remote';
  const origin = r.remotes.find(x => x.name === 'origin') || r.remotes[0];
  const mine = x => !!x.owner && (state.view.myOwners || []).some(m => m.toLowerCase() === x.owner.toLowerCase());
  if (r.kind === 'mine') return (r.remotes.find(mine) || origin).label;
  if (r.kind === 'fork') return `your fork of ${(r.remotes.find(x => x.owner && !mine(x)) || origin).label}`;
  if (r.kind === 'clone') return `clone of ${origin.label}`;
  return origin.label;
}

// Long folder names break after a separator instead of in the middle of a word.
const breakable = text => esc(text).replace(/([_/.-])/g, '$1<wbr>');

function blockUnread(s) {
  const label = s.incomplete ? 'not fully checked' : 'couldn’t read';
  return `<span class="block"><span class="pill outline">${label}</span></span>`;
}
function blockUnsaved(s) {
  if (!s.unsaved) return '';
  const places = s.unsaved.checkouts > 1 ? ` in ${s.unsaved.checkouts} places` : '';
  return `<span class="block"><span class="pill">${num(s.unsaved.files)}</span><span class="unit">${s.unsaved.files === 1 ? 'file' : 'files'}${places}<span class="visually-hidden"> not saved</span></span></span>`;
}
function blockLocal(s) {
  if (!s.local) return '';
  if (s.local.kind === 'no-remote') {
    return `<span class="block"><span class="pill outline">no remote</span><span class="unit">${plural(s.local.commits, 'commit')}</span></span>`;
  }
  const useCommits = s.local.commits >= s.local.branches;
  const n = useCommits ? s.local.commits : s.local.branches;
  const unit = useCommits ? (n === 1 ? 'commit' : 'commits') : (n === 1 ? 'branch' : 'branches');
  return `<span class="block"><span class="pill">${num(n)}${useCommits && s.local.capped ? '+' : ''}</span><span class="unit">${unit}<span class="visually-hidden"> only on this PC</span></span></span>`;
}
function blockPushed(s) {
  if (!s.pushed) return '';
  if (s.pushed.unknown) return `<span class="block"><span class="pill outline">unknown</span><span class="unit">can’t tell<span class="visually-hidden"> whether it is merged</span></span></span>`;
  return `<span class="block"><span class="pill">${num(s.pushed.branches)}</span><span class="unit">${s.pushed.branches === 1 ? 'branch' : 'branches'}<span class="visually-hidden"> pushed, not merged</span></span></span>`;
}

function rowHtml(r) {
  const s = r.summary;
  const t = triageOf(r.id);
  const open = state.openId === r.id;
  const flags = [];
  if (t.changedSinceParked) flags.push('<span class="flag">changed since you parked it</span>');
  if (s.behind) flags.push(`<span class="flag-warn">${num(s.behind.by)} behind ${esc(s.behind.of)}</span>`);
  if (s.incomplete && s.stage !== 'unreadable') flags.push('<span class="flag">not fully checked</span>');
  if (s.unreadable && s.stage !== 'unreadable') flags.push(`<span class="flag-warn">${plural(s.unreadable, 'checkout')} unreadable</span>`);
  if (s.unsaved?.conflicts) flags.push(`<span class="flag">${plural(s.unsaved.conflicts, 'conflict')}</span>`);
  if (s.unsaved?.operations?.length) flags.push(`<span class="flag">${esc(s.unsaved.operations[0])} in progress</span>`);
  const meta = [esc(r.domain), esc(kindLabel(r))];
  if (r.checkouts.length > 1) meta.push(`${r.checkouts.length} checkouts`);
  const done = s.stage === 'done';
  const unread = s.stage === 'unreadable';
  const lane = done ? ' done-line' : '';
  const when = s.activityAt ? age(s.activityAt) : unread ? 'not known' : 'no commits';
  const cls = ['row', open && 'is-open', state.selId === r.id && 'is-selected', t.triage === 'focus' && 'is-focus'].filter(Boolean).join(' ');
  return `<li class="${cls}" data-id="${esc(r.id)}">
    <div class="row-line">
      <button class="star" data-act="focus" data-id="${esc(r.id)}" aria-pressed="${t.triage === 'focus'}" title="${t.triage === 'focus' ? 'Stop focusing' : 'Focus: keep at the top'}">${icon('star')}<span class="visually-hidden">Focus ${esc(r.name)}</span></button>
      <button class="row-open" data-act="open" data-id="${esc(r.id)}" aria-expanded="${open}">
        <span class="cell c-name"><span class="name">${breakable(r.name)}</span><span class="meta">${meta.map(m => `<span>${m}</span>`).join('')}${flags.join('')}${t.note ? `<span class="note">“${esc(t.note)}”</span>` : ''}</span></span>
        <span class="cell c-stage s-unsaved${lane}${unread ? ' c-wide' : ''}">${unread ? blockUnread(s) : blockUnsaved(s)}</span>
        <span class="cell c-stage s-local${lane}">${blockLocal(s)}</span>
        <span class="cell c-stage s-pushed${lane}">${blockPushed(s)}</span>
        <span class="cell c-finish"></span>
        <span class="cell c-after"><span class="after-text">${done ? icon('check') : ''}${when}</span><svg class="i caret" aria-hidden="true"><use href="#i-chevron-down"/></svg></span>
      </button>
    </div>
    ${open ? detailHtml(r) : ''}
  </li>`;
}

const copyBtn = (text, label = 'Copy') => `<button class="btn btn-small" data-act="copy" data-text="${esc(text)}">${icon('copy')}${label}</button>`;
const cmdHtml = text => `<div class="cmd"><code>${esc(text)}</code>${copyBtn(text)}</div>`;

function limited(key, items, limit, render, noun) {
  const all = state.more.has(key);
  const shown = all ? items : items.slice(0, limit);
  let html = shown.map(render).join('');
  if (items.length > limit) {
    html += `<div class="more-items"><button class="btn btn-small btn-quiet" data-act="more" data-key="${esc(key)}">${all ? 'Show fewer' : `Show all ${items.length} ${noun}`}</button></div>`;
  }
  return html;
}

function checkoutHtml(r, c) {
  const idx = r.checkouts.indexOf(c);
  const parts = [];
  const edited = c.staged + c.unstaged;
  if (edited) parts.push(`${num(edited)} edited`);
  if (c.untracked) parts.push(`${num(c.untracked)} new`);
  if (c.conflicted) parts.push(`${num(c.conflicted)} in conflict`);
  if (c.operation) parts.push(`${c.operation} in progress`);
  const key = `files:${r.id}:${idx}`;
  const all = state.more.has(key);
  const files = all ? c.files : c.files.slice(0, 6);
  const words = { modified: 'edited', staged: 'staged', untracked: 'new', conflict: 'conflict' };
  const hidden = c.changed - files.length;
  const where = c.branch || (c.detached ? 'a detached commit' : 'no branch');
  return `<div class="item">
    <div class="item-title"><span class="mono">${esc(c.main ? 'Main folder' : c.rel)}</span></div>
    <div class="item-sub">On ${esc(where)}. ${parts.join(', ')}. Last touched ${age(c.newestChangeAt)}.</div>
    <ul class="files">${files.map(f => `<li><span class="k k-${esc(f.kind)}">${words[f.kind] || 'changed'}</span><span>${esc(f.path)}</span></li>`).join('')}
      ${hidden > 0 ? `<li class="more">${c.files.length > files.length ? `<button class="btn btn-small btn-quiet" data-act="more" data-key="${esc(key)}">Show ${c.files.length - files.length} more</button>` : `and ${num(hidden)} more`}</li>` : ''}
      ${all && c.files.length > 6 ? `<li class="more">${c.changed > c.files.length ? `and ${num(c.changed - c.files.length)} more not listed. ` : ''}<button class="btn btn-small btn-quiet" data-act="more" data-key="${esc(key)}">Show fewer</button></li>` : ''}
    </ul>
    ${idx === 0 ? '' : `<div class="item-actions">
      <button class="btn btn-small" data-act="launch" data-target="folder" data-id="${esc(r.id)}" data-idx="${idx}">${icon('folder-open')}Open folder</button>
      <button class="btn btn-small" data-act="launch" data-target="editor" data-id="${esc(r.id)}" data-idx="${idx}">${icon('code-xml')}Open in editor</button>
      <button class="btn btn-small" data-act="launch" data-target="terminal" data-id="${esc(r.id)}" data-idx="${idx}">${icon('terminal')}Open terminal</button>
    </div>`}
  </div>`;
}

function branchWeb(r, b) {
  if (!b.upstream) return null;
  const slash = b.upstream.indexOf('/');
  const remote = r.remotes.find(x => x.name === b.upstream.slice(0, slash));
  if (!remote?.web) return null;
  const name = b.upstream.slice(slash + 1).split('/').map(encodeURIComponent).join('/');
  return `${remote.web}/compare/${name}?expand=1`;
}

function branchHtml(r, b, mode) {
  const bits = [];
  if (mode === 'local') bits.push(b.unpushedCount ? `${plural(b.unpushedCount, 'commit')} not on any remote` : 'shares its unpushed commits with another branch');
  if (mode === 'pushed') bits.push(`${plural(b.baseAhead, 'commit')} ahead of ${esc(r.base)}`);
  if (b.gone) bits.push('its remote branch was deleted');
  bits.push(`newest ${age(b.tipAt)}`);
  if (b.checkout) bits.push(`checked out in ${esc(b.checkout === r.checkouts[0].rel ? 'the main folder' : b.checkout)}`);
  const web = mode === 'pushed' ? branchWeb(r, b) : null;
  const push = mode === 'local' && r.hasRemote && !b.detached ? `git push -u origin ${b.name}` : null;
  return `<div class="item">
    <div class="item-title"><span class="mono">${esc(b.name)}</span></div>
    <div class="item-sub">${bits.join(', ')}.</div>
    <div class="item-sub">“${esc(b.subject)}”</div>
    ${web || push ? `<div class="item-actions">${web ? `<a class="btn btn-small" href="${esc(web)}" target="_blank" rel="noreferrer noopener">Open its pull request page</a>` : ''}${push ? copyBtn(push, 'Copy push command') : ''}</div>` : ''}
  </div>`;
}

function detailHtml(r) {
  const s = r.summary;
  const t = triageOf(r.id);
  const id = esc(r.id);
  const sections = [];

  if (r.error) {
    sections.push(`<div class="sec s-unsaved"><h3>Couldn’t read</h3><p class="why">${esc(r.error.message)}</p>${r.error.fix ? `<p class="item-sub">If you trust this folder, this tells git to read it:</p>${cmdHtml(r.error.fix)}` : ''}</div>`);
  } else if (s.incomplete) {
    sections.push(`<div class="sec s-unsaved"><h3>Not fully checked</h3><p class="why">git did not answer every question about this repo, so nothing here is reported as finished.</p><p class="item-sub">${esc(s.incomplete)}</p></div>`);
  }
  const dirty = r.checkouts.filter(c => !c.error && (c.changed > 0 || c.operation)).sort((a, b) => (b.newestChangeAt || 0) - (a.newestChangeAt || 0));
  if (dirty.length) {
    const clean = r.checkouts.filter(c => !c.error && !c.changed && !c.operation).length;
    sections.push(`<div class="sec s-unsaved"><h3>Not saved</h3>
      <p class="why">Changed files that are in no commit. Nothing protects them but this disk.</p>
      <div class="items">${limited(`co:${r.id}`, dirty, 4, c => checkoutHtml(r, c), 'checkouts with changes')}</div>
      ${clean ? `<p class="more-items">${plural(clean, 'other checkout')} ${clean === 1 ? 'is' : 'are'} clean.</p>` : ''}</div>`);
  }
  if (s.local?.kind === 'no-remote') {
    sections.push(`<div class="sec s-local"><h3>Not pushed</h3>
      <p class="why">This repo has no remote. All ${plural(s.local.commits, 'commit')} on ${plural(s.local.branches, 'branch', 'branches')} live only here.</p>
      <p class="item-sub">To give it a private home on GitHub, run this in the folder when you are ready:</p>
      ${cmdHtml(`gh repo create ${r.name.split('/').pop()} --private --source . --push`)}</div>`);
  } else {
    const stuck = r.branches.filter(b => b.unpushedTip && b.landed !== true);
    if (stuck.length) {
      sections.push(`<div class="sec s-local"><h3>Not pushed</h3>
        <p class="why">Commits that exist only on this PC. If this disk fails, they are gone.</p>
        <div class="items">${limited(`lb:${r.id}`, stuck, 5, b => branchHtml(r, b, 'local'), 'branches')}</div></div>`);
    }
  }
  const waiting = r.hasRemote ? r.branches.filter(b => !b.unpushedTip && b.baseAhead > 0 && b.landed !== true) : [];
  if (waiting.length) {
    // "Merged" is judged against what the last fetch brought down, so say how old that is.
    const fetchedLongAgo = !r.lastFetchAt || Date.now() - r.lastFetchAt > 86400000;
    sections.push(`<div class="sec s-pushed"><h3>Not merged</h3>
      <p class="why">On a remote, but not part of ${esc(r.base)}. Usually a pull request that is open, or one nobody opened.</p>${fetchedLongAgo ? `<div class="why-action"><p class="why"><strong>Last fetched ${r.lastFetchAt ? age(r.lastFetchAt) : 'never'}</strong>, so a merge since then would not show yet.</p><button class="btn btn-small" data-act="fetch" data-id="${id}">${icon('cloud-download')}Fetch from remote</button></div>` : ''}
      <div class="items">${limited(`pb:${r.id}`, waiting, 5, b => branchHtml(r, b, 'pushed'), 'branches')}</div></div>`);
  }
  if (s.pushed?.unknown) {
    const remote = (r.remotes.find(x => x.name === 'origin') || r.remotes[0]).name;
    sections.push(`<div class="sec s-pushed"><h3>Not merged? Can’t tell</h3>
      <p class="why">This clone does not record which branch is the remote’s default, so Finish Line cannot say whether the pushed work is merged. It is listed as unfinished rather than guessed at.</p>
      <p class="item-sub">This asks the remote once and records the answer (it contacts the remote):</p>
      ${cmdHtml(`git remote set-head ${remote} --auto`)}</div>`);
  }
  const landed = r.branches.filter(b => b.landed === true);
  if (landed.length) {
    sections.push(`<div class="sec s-done"><h3>Already across</h3>
      <p class="why">Everything on ${landed.length === 1 ? 'this local branch' : `these ${landed.length} local branches`} is already contained in ${esc(r.base)}, often after a squash merge. Safe to delete when you want less clutter.</p>
      ${cmdHtml(`git branch -D ${landed.map(b => b.name).join(' ')}`)}</div>`);
  }

  const house = [];
  if (s.behind) house.push(`<div class="item"><div class="item-title">The main folder is ${plural(s.behind.by, 'commit')} behind ${esc(s.behind.of)}</div><div class="item-sub">As of the last fetch, ${r.lastFetchAt ? age(r.lastFetchAt) : 'never'}. Do not build or deploy from it without updating.</div></div>`);
  if (s.stashes) house.push(`<div class="item"><div class="item-title">${plural(s.stashes, 'stash', 'stashes')}</div><div class="item-sub">Stashed work is easy to forget.</div>${cmdHtml('git stash list')}</div>`);
  for (const c of r.checkouts.filter(c => c.error && r.summary.stage !== 'unreadable')) {
    house.push(`<div class="item"><div class="item-title"><span class="mono">${esc(c.rel)}</span> could not be read</div><div class="item-sub">${esc(c.error.message)}</div>${c.error.fix ? cmdHtml(c.error.fix) : ''}</div>`);
  }
  if (s.missingWorktrees) house.push(`<div class="item"><div class="item-title">${plural(s.missingWorktrees, 'worktree folder')} no longer exist${s.missingWorktrees === 1 ? 's' : ''}</div><div class="item-sub">The repo still lists ${s.missingWorktrees === 1 ? 'it' : 'them'}. This clears the stale entries:</div>${cmdHtml('git worktree prune')}</div>`);
  if (r.stateNote) house.push(`<div class="item"><div class="item-title">Its state note was written ${age(r.stateNote.updatedAt)}</div><div class="item-actions"><a class="btn btn-small" href="obsidian://open?path=${encodeURIComponent(r.stateNote.path)}">Open ${esc(r.stateNote.file)} in Obsidian</a></div></div>`);
  if (house.length) sections.push(`<div class="sec sec-plain"><h3>Worth knowing</h3><div class="items">${house.join('')}</div></div>`);
  if (sections.length === 0) {
    sections.push(`<div class="sec s-done"><h3>Across the line</h3><p class="why">Nothing unsaved, nothing unpushed, nothing waiting on a merge${r.lastFetchAt ? `, as of the last fetch ${age(r.lastFetchAt)}` : ''}.</p></div>`);
  }

  const remotes = r.remotes.map(x => x.web ? `<a href="${esc(x.web)}" target="_blank" rel="noreferrer noopener">${esc(x.name)}: ${esc(x.label)}</a>` : `<span>${esc(x.name)}: ${esc(x.label)}</span>`);
  const parked = t.triage === 'parked';
  const parkLabel = parked && !t.changedSinceParked ? 'Unpark' : t.changedSinceParked ? 'Park again' : 'Park until it changes';
  return `<div class="detail">
    <div class="detail-do">
      <div>
        <button class="btn btn-primary btn-block" data-act="prompt" data-id="${id}">${icon('copy')}Copy a handoff for an agent</button>
        <p class="do-hint">A brief of this repo’s unfinished work, ready to paste.</p>
      </div>
      <div class="do-list">
        <button class="btn btn-quiet" data-act="launch" data-target="folder" data-id="${id}" data-idx="0">${icon('folder-open')}Open folder</button>
        <button class="btn btn-quiet" data-act="launch" data-target="editor" data-id="${id}" data-idx="0">${icon('code-xml')}Open in editor</button>
        <button class="btn btn-quiet" data-act="launch" data-target="terminal" data-id="${id}" data-idx="0">${icon('terminal')}Open terminal</button>
        <button class="btn btn-quiet" data-act="rescan" data-id="${id}">${icon('refresh-cw')}Check this repo again</button>
        ${r.hasRemote ? `<button class="btn btn-quiet" data-act="fetch" data-id="${id}" title="Runs git fetch, the one action here that contacts the remote">${icon('cloud-download')}Fetch from remote</button>` : ''}
        <button class="btn btn-quiet" data-act="park" data-id="${id}">${icon('circle-parking')}${parkLabel}</button>
        ${t.changedSinceParked ? `<button class="btn btn-quiet" data-act="unpark" data-id="${id}">${icon('x')}Unpark</button>` : ''}
      </div>
      <div class="do-note">
        <label for="note-${id}">Note to self</label>
        <input id="note-${id}" data-note="${id}" type="text" maxlength="500" value="${esc(t.note)}" placeholder="One line for next time">
        <p>Saved when you leave this box.</p>
      </div>
    </div>
    <div class="sections">${sections.join('')}</div>
    <div class="detail-facts">
      <span class="path">${esc(r.path)}</span>
      ${remotes.join('')}
      ${r.base ? `<span>Done means merged into ${esc(r.base)}${s.baseUncertain ? ' (a guess: the remote’s default branch is not recorded here)' : ''}.</span>` : ''}
      ${r.landedCheckSkipped ? '<span>Squash-merge check skipped: this repo configures its own merge program.</span>' : ''}
      ${r.hasRemote ? `<span>Last fetched ${r.lastFetchAt ? age(r.lastFetchAt) : 'never'}.</span>` : ''}
    </div>
  </div>`;
}

function renderList() {
  const rows = visibleRepos();
  if (state.selId && !rows.some(r => r.id === state.selId)) state.selId = null;
  const active = document.activeElement;
  const focusKey = active?.dataset?.act ? `${active.dataset.act}|${active.dataset.id || ''}|${active.dataset.key || ''}|${active.dataset.target || ''}|${active.dataset.idx || ''}` : null;
  // A background re-check redraws the list; a half-typed note must survive that.
  const draft = active?.dataset?.note ? { id: active.dataset.note, value: active.value, at: active.selectionStart } : null;
  $('list').innerHTML = rows.map(rowHtml).join('');
  if (draft) {
    const input = $('list').querySelector(`[data-note="${CSS.escape(draft.id)}"]`);
    if (input) { input.value = draft.value; input.focus({ preventScroll: true }); input.setSelectionRange(draft.at, draft.at); }
  }
  if (focusKey) {
    for (const el of $('list').querySelectorAll('[data-act]')) {
      const key = `${el.dataset.act}|${el.dataset.id || ''}|${el.dataset.key || ''}|${el.dataset.target || ''}|${el.dataset.idx || ''}`;
      if (key === focusKey) { el.focus({ preventScroll: true }); break; }
    }
  }
  $('track-head').hidden = rows.length === 0;
  renderEmpty(rows);
  const filtered = state.domain !== 'all' || state.stage || state.q.trim();
  const orphans = state.view.orphans || [];
  const orphanNote = orphans.length
    ? `<p class="orphans">${plural(orphans.length, 'worktree folder')} point${orphans.length === 1 ? 's' : ''} at a repo that no longer exists: ${orphans.slice(0, 5).map(o => `<code>${esc(o.rel)}</code>`).join(', ')}${orphans.length > 5 ? ', and more' : ''}.</p>`
    : '';
  $('bulk').innerHTML = (state.tab === 'open' && filtered && rows.length > 1
    ? `<span>${rows.length} repos shown.</span><button class="btn btn-small" data-act="park-all">Park all ${rows.length} until they change</button><button class="btn btn-small btn-quiet" data-act="clear">Clear filters</button>`
    : (filtered && rows.length ? `<button class="btn btn-small btn-quiet" data-act="clear">Clear filters</button>` : '')) + orphanNote;
}

function renderEmpty(rows = visibleRepos()) {
  const empty = $('empty');
  const v = state.view;
  if (!v || rows.length > 0) { empty.hidden = true; return; }
  empty.hidden = false;
  const filtered = state.domain !== 'all' || state.stage || state.q.trim();
  const q = state.q.trim();
  if (!v.scannedAt && !state.scanning && state.scanDone) {
    empty.innerHTML = `<h3>The results did not load</h3><p>The check finished, but this page could not read its results. Reload the page to see them.</p>`;
  } else if (!v.scannedAt && !state.scanning) {
    empty.innerHTML = `<h3>The first check did not finish</h3><p>Nothing has been read yet. Run the check again to see where your work stands.</p><button class="btn btn-primary" data-act="refresh">Check again</button>`;
  } else if (!v.scannedAt) {
    const p = state.progress;
    const pct = p?.total ? Math.max(2, Math.round((p.done / p.total) * 100)) : 2;
    empty.innerHTML = `<div class="run"><h3>${p?.total ? `Checked ${p.done} of ${p.total} repos` : 'Finding your repositories'}</h3>
      <div class="run-lane" role="progressbar" aria-label="Repos checked" aria-valuemin="0" aria-valuemax="${p?.total || 100}" aria-valuenow="${p?.done || 0}"><span class="run-track"><span class="run-fill" id="run-fill"></span></span></div>
      <p>${p?.last ? esc(p.last) : p?.total ? 'Asking git about each one' : 'Looking for folders that contain a .git'}</p></div>`;
    $('run-fill').style.width = `${pct}%`;
  } else if (filtered) {
    empty.innerHTML = `<h3>No repo matches</h3><p>Nothing here fits ${q ? `“${esc(q)}”` : 'the filters you set'}.</p><button class="btn" data-act="clear">Clear filters</button>`;
  } else if (state.tab === 'open') {
    const anyDone = v.repos.some(r => tabOf(r) === 'done');
    empty.innerHTML = `<div class="empty-flag" aria-hidden="true"></div><h3>Nothing is waiting</h3><p>Every repo is across the line or parked.</p>${anyDone ? '<button class="btn" data-act="tab" data-tab="done">See what crossed the line</button>' : ''}`;
  } else if (state.tab === 'parked') {
    empty.innerHTML = `<h3>Nothing is parked</h3><p>Park a repo to hide it until something in it changes.</p>`;
  } else {
    empty.innerHTML = `<h3>Nothing here yet</h3>`;
  }
}

function inlineMd(line) {
  let t = line.replace(/^[-*]\s+/, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, (m, a) => a.split('/').pop())
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  t = esc(t);
  return t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
}

function renderNotes() {
  const notes = state.view.notes || [];
  if (notes.length === 0) { $('notes').innerHTML = ''; return; }
  $('notes').innerHTML = `<div><h2 class="notes-head">What your notes say</h2>
    <p class="notes-why">Written by you or an agent, so only as current as their date. The list beside this is read from git each time.</p></div>` +
    notes.map(n => {
      const old = n.updatedAt && Date.now() - n.updatedAt > 3 * 86400000;
      return `<article class="note-card">
        <h3>${esc(n.label)} <span class="note-age${old ? ' old' : ''}">${n.updatedAt ? `written ${age(n.updatedAt)}` : ''}</span></h3>
        ${n.error ? `<p class="item-sub">${esc(n.error)}</p>` : `<ul>${n.lines.map(l => `<li>${inlineMd(l)}</li>`).join('')}</ul>`}
        <p class="note-links"><a href="obsidian://open?path=${encodeURIComponent(n.path)}">Open in Obsidian</a></p>
      </article>`;
    }).join('');
}

// ---------- feedback ----------

let toastTimer = null;
function toast(message, { undo = null, error = false } = {}) {
  const el = $('toast');
  el.className = `toast${error ? ' is-error' : ''}`;
  el.innerHTML = `${icon(error ? 'circle-alert' : 'check')}<span>${esc(message)}</span>${undo ? '<button type="button" data-act="undo">Undo</button>' : ''}`;
  el.hidden = false;
  el._undo = undo;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; el._undo = null; }, undo ? 9000 : 4500);
}

async function copy(text, said = 'Copied.') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.append(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) return toast('Copying was blocked by the browser.', { error: true });
  }
  toast(said);
}

// ---------- the owner's commands ----------

const repoById = id => state.view.repos.find(r => r.id === id);

async function sendTriage(commands, message) {
  let res;
  try { res = await api('/api/triage', { commands }); } catch { return toast('Not saved: Finish Line is not running.', { error: true }); }
  const failed = (res.results || []).find(r => !r.ok);
  state.view = await api('/api/view');
  render();
  if (!res.results || failed) {
    return toast(`Not saved: ${failed?.error?.message || res.error?.message || 'unknown error'}`, { error: true });
  }
  return res.results;
}

async function setTriage(ids, value, message) {
  const before = ids.map(id => ({ id, prev: triageOf(id) }));
  const results = await sendTriage(before.map(b => ({ op: 'triage.set', repoId: b.id, value, expectedRev: b.prev.rev, key: crypto.randomUUID() })));
  if (!results) return;
  // Undo restores what was there, but only if nothing else touched the repo in between.
  const undo = () => sendTriage(before.map((b, i) => ({
    op: 'triage.set', repoId: b.id, value: b.prev.triage === 'parked' && !b.prev.parked ? 'none' : (b.prev.triage || 'none'),
    expectedRev: results[i].entry.rev, key: crypto.randomUUID(),
  }))).then(r => r && toast('Undone.'));
  toast(message, { undo });
}

function toggleFocus(id) {
  const r = repoById(id); if (!r) return;
  const on = triageOf(id).triage === 'focus';
  setTriage([id], on ? 'none' : 'focus', on ? `${r.name} is no longer focused.` : `${r.name} is focused and stays at the top.`);
}
function togglePark(id) {
  const r = repoById(id); if (!r) return;
  const t = triageOf(id);
  if (t.parked) return setTriage([id], 'none', `${r.name} is back in the list.`);
  if (state.openId === id) state.openId = null;
  setTriage([id], 'parked', `${r.name} is parked. It comes back if anything in it changes.`);
}

async function saveNote(input) {
  const id = input.dataset.note;
  const t = triageOf(id);
  const text = input.value.trim();
  if (text === (t.note || '')) return;
  const results = await sendTriage([{ op: 'note.set', repoId: id, text, expectedRev: t.rev, key: crypto.randomUUID() }]);
  if (results) toast(text ? 'Note saved.' : 'Note cleared.');
}

async function launch(id, idx, target) {
  const names = { folder: 'the folder', editor: 'the editor', terminal: 'a terminal' };
  try {
    const res = await api('/api/open', { id, checkout: Number(idx) || 0, target });
    if (res.ok) toast(`Opening ${names[target]}…`);
    else toast(res.error?.message || 'That could not be opened.', { error: true });
  } catch { toast('Finish Line is not running.', { error: true }); }
}

async function rescan(id, fetchFirst) {
  const r = repoById(id); if (!r) return;
  toast(fetchFirst ? `Fetching ${r.name}…` : `Checking ${r.name}…`);
  try {
    const res = await api(fetchFirst ? '/api/fetch' : '/api/rescan', { id });
    if (!res.ok) return toast(res.error?.message || 'That did not work.', { error: true });
    state.view = await api('/api/view');
    render();
    toast(fetchFirst ? `Fetched ${r.name}.` : `${r.name} is up to date on this page.`);
  } catch { /* offline banner already says so */ }
}

function openRepo(id, { toggle = true } = {}) {
  const r = repoById(id); if (!r) return;
  const wanted = tabOf(r);
  // A jump must always land on its repo, so filters that would hide the row are cleared first.
  // A repo that is already in view keeps the person's search, area and stage filters.
  const hidden = !toggle && !visibleRepos().some(x => x.id === id);
  if (state.tab !== wanted || hidden) { state.tab = wanted; state.domain = 'all'; state.stage = null; state.q = ''; $('search').value = ''; }
  state.openId = toggle && state.openId === id ? null : id;
  state.selId = id;
  render();
  const row = document.querySelector(`.row[data-id="${CSS.escape(id)}"]`);
  row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  if (!toggle) row?.querySelector('button, a, summary')?.focus({ preventScroll: true });
}

function clearFilters() {
  state.domain = 'all'; state.stage = null; state.q = ''; $('search').value = '';
  savePrefs(); render();
}

// ---------- events ----------

document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const { act, id } = el.dataset;
  if (act === 'jump') { ev.preventDefault(); openRepo(id, { toggle: false }); }
  else if (act === 'open') openRepo(id);
  else if (act === 'tab') { state.tab = el.dataset.tab; state.openId = null; state.stage = null; savePrefs(); render(); }
  else if (act === 'stage') { state.stage = state.stage === el.dataset.stage ? null : el.dataset.stage; render(); }
  else if (act === 'focus') toggleFocus(id);
  else if (act === 'park') togglePark(id);
  else if (act === 'unpark') setTriage([id], 'none', `${repoById(id).name} is back in the list.`);
  else if (act === 'prompt') copy(agentPrompt(repoById(id)), 'Handoff copied. Paste it to your agent.');
  else if (act === 'copy') copy(el.dataset.text);
  else if (act === 'launch') launch(id, el.dataset.idx, el.dataset.target);
  else if (act === 'rescan') rescan(id, false);
  else if (act === 'fetch') rescan(id, true);
  else if (act === 'more') { state.more.has(el.dataset.key) ? state.more.delete(el.dataset.key) : state.more.add(el.dataset.key); renderList(); }
  else if (act === 'clear') clearFilters();
  else if (act === 'retry') retry();
  else if (act === 'refresh') refresh();
  else if (act === 'undo') { const fn = $('toast')._undo; $('toast').hidden = true; fn?.(); }
  else if (act === 'park-all') {
    const rows = visibleRepos();
    setTriage(rows.map(r => r.id), 'parked', `Parked ${rows.length} repos. Each comes back if it changes.`);
  }
});

async function showHistory() {
  const list = $('receipt-list');
  list.innerHTML = '<li class="receipt-empty">Loading…</li>';
  $('receipts').showModal();
  try {
    const { receipts } = await api('/api/receipts');
    const who = r => (r.actor === 'browser' ? 'This page' : `Command line${r.label ? ` (${esc(r.label)})` : ''}`);
    list.innerHTML = receipts.length === 0
      ? '<li class="receipt-empty">Nothing has been changed yet. Focusing, parking, notes and fetches will show up here.</li>'
      : receipts.map(r => `<li><span class="receipt-what"><strong>${esc(r.target)}</strong>: ${esc(describeReceipt(r))}</span><span class="receipt-who">${who(r)} · ${age(r.at)}</span></li>`).join('');
  } catch {
    list.innerHTML = '<li class="receipt-empty">Finish Line is not running, so the history cannot be read.</li>';
  }
}

$('refresh').addEventListener('click', refresh);
$('history').addEventListener('click', showHistory);
$('help').addEventListener('click', () => $('keys').showModal());
$('search').addEventListener('input', ev => { state.q = ev.target.value; renderControls(); renderList(); });
$('domain').addEventListener('change', ev => { state.domain = ev.target.value; savePrefs(); renderControls(); renderList(); });
$('sort').addEventListener('change', ev => { state.sort = ev.target.value; savePrefs(); renderList(); });
document.addEventListener('focusout', ev => { if (ev.target.dataset?.note) saveNote(ev.target); });

document.addEventListener('keydown', ev => {
  const typing = ev.target.matches('input, select, textarea');
  if ($('receipts').open) return;
  if (ev.key === 'Escape') {
    if ($('keys').open) return;
    if (typing) { if (ev.target.id === 'search' && state.q) { clearFilters(); } ev.target.blur(); return; }
    if (state.openId) { state.openId = null; render(); }
    return;
  }
  if (typing) {
    if (ev.key === 'Enter' && ev.target.dataset?.note) ev.target.blur();
    return;
  }
  if (ev.ctrlKey || ev.metaKey || ev.altKey || $('keys').open) return;
  const rows = visibleRepos();
  const index = rows.findIndex(r => r.id === state.selId);
  const move = delta => {
    if (rows.length === 0) return;
    const next = rows[Math.max(0, Math.min(rows.length - 1, index === -1 ? 0 : index + delta))];
    state.selId = next.id;
    renderList();
    document.querySelector(`.row[data-id="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: 'nearest' });
    ev.preventDefault();
  };
  const key = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  const onButton = ev.target.matches('button, a');
  if (key === 'j' || key === 'ArrowDown') return move(1);
  if (key === 'k' || key === 'ArrowUp') return move(-1);
  if (key === '/') { $('search').focus(); ev.preventDefault(); return; }
  if (key === 'r') return refresh();
  if (key === '?') return $('keys').showModal();
  if (!state.selId) return;
  if (key === 'Enter' && !onButton) return openRepo(state.selId);
  if (key === 'f') return toggleFocus(state.selId);
  if (key === 'p') return togglePark(state.selId);
  if (key === 'c') return copy(agentPrompt(repoById(state.selId)), 'Handoff copied. Paste it to your agent.');
  if (key === 'o') return launch(state.selId, 0, 'folder');
});

setInterval(() => { if (state.view && !state.scanning) renderTop(); }, 30000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.view && isStale() && !state.offline) refresh();
});

load().catch(showDown);
