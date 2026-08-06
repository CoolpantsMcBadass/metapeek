// Copied from renderer/app.js by tools/bundle.js. Edit that file, not this one.
'use strict';
// Renders a finished report into a narrow inspector panel. This file has no
// knowledge of file formats; it only knows how to say what the analysis found.
//
// The panel is small on purpose, so everything long is progressive: a stat
// explains itself when you click it, a finding opens past its first two lines,
// and the raw fields stay shut until asked for.

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const state = { current: null, compare: [] };

// A rendering fault must never leave a blank window with no explanation.
window.addEventListener('error', (e) => reportCrash(e.error || e.message));
window.addEventListener('unhandledrejection', (e) => reportCrash(e.reason));

function reportCrash(err) {
  const root = $('sheet');
  root.textContent = '';
  const head = el('div', 'head');
  head.appendChild(el('h1', 'head-name', 'This report could not be drawn'));
  root.appendChild(head);
  const pre = el('p', 'kv-v', err && err.stack ? err.stack : String(err));
  pre.style.padding = '12px 14px';
  pre.style.whiteSpace = 'pre-wrap';
  root.appendChild(pre);
  show('sheet');
}

// ---------- vocabulary ----------

const SEV_WORD = { high: 'Revealing', medium: 'Notable', low: 'Minor', info: 'Note' };

const BAND_HEADLINE = {
  clean: 'Nothing identifying found',
  low: 'A little about you',
  moderate: 'A fair amount about you',
  high: 'A lot about you',
};

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

// Short form for the panel, where every character costs width.
function fmtWhen(iso) {
  const d = new Date(iso);
  return d.toLocaleString('en-GB', {
    day: '2-digit', month: 'short', year: '2-digit',
    hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
  }).replace(',', '');
}

// Full form for anything leaving the app.
function fmtFull(iso) {
  const d = new Date(iso);
  return d.toLocaleString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
  }).replace(',', '');
}

function fmtDay(iso) {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

const plural = (n, one, many) => (n === 1 ? one : many);

// ---------- screens ----------

function show(which) {
  for (const id of ['idle', 'busy', 'sheet', 'compare']) {
    $(id).classList.toggle('hidden', id !== which);
  }
  // An empty tray is a bar of nothing, so it goes away rather than sitting
  // there. The comparison screen leaves it empty on purpose.
  const hasTray = which !== 'idle' && which !== 'busy' && $('tray').childElementCount > 0;
  $('tray').classList.toggle('hidden', !hasTray);
  document.body.classList.toggle('has-tray', hasTray);
  if (which === 'idle') setTitle('MetaPeek');
  syncChrome(which);
  $('app').scrollTop = 0;
  requestAnimationFrame(() => { $('app').scrollTop = 0; });
}

function setTitle(text) {
  $('titlebar-name').textContent = text;
}

// ---------- window chrome ----------

// The toolbar, the location field and the status bar all describe whatever is
// on the bench, so they are refreshed from one place whenever the screen
// changes. A control with nothing to act on is disabled rather than left
// looking live.
function syncChrome(which) {
  const r = which === 'sheet' ? state.current : null;
  const pair = which === 'compare' ? state.compare : [];
  const path = r && r.file ? r.file.path : null;

  // Some of this chrome only exists in the app: the web page cannot reveal a
  // file in Finder and has no folder to name.
  const setDisabled = (id, off) => {
    const node = $(id);
    if (node) node.disabled = off;
  };
  setDisabled('t-reveal', !path);
  setDisabled('t-scrub', !(r && r.scrub && r.scrub.supported && path));
  // Hidden rather than disabled: on almost every document there is nothing
  // covered, and a permanently dead button is one of the things this window
  // is not supposed to have.
  const canUncover = !!(r && r.uncover && r.uncover.available && path);
  const uncoverBtn = $('t-uncover');
  if (uncoverBtn) uncoverBtn.hidden = !canUncover;
  setDisabled('t-save', !(r || pair.length));

  const loc = $('loc');
  if (loc && path) {
    const cut = path.lastIndexOf('/') + 1;
    $('loc-dir').textContent = prettyDir(path.slice(0, cut));
    $('loc-base').textContent = path.slice(cut);
    $('loc-field').dataset.tip = `Show “${path.slice(cut)}” in Finder`;
    loc.classList.remove('hidden');
  } else if (loc) {
    loc.classList.add('hidden');
  }

  const { all, loud } = tally(r);
  const count = $('tool-count');
  count.textContent = all ? `${all} ${plural(all, 'finding', 'findings')}` : '';
  count.classList.toggle('hot', loud > 0);

  setStatus(statusFor(which, r, pair), loud > 0);
  const fields = r ? countFields(r) : 0;
  cell('status-fields', fields ? `${fields} ${plural(fields, 'field', 'fields')}` : '');
  cell('status-size', r && r.file ? fmtBytes(r.file.size) : '');
}

// What the file gives away and what does not add up, counted together: both
// are things the report asks you to look at.
function tally(r) {
  if (!r) return { all: 0, loud: 0 };
  const items = [...(r.leaks || []), ...(r.anomalies || [])];
  return { all: items.length, loud: items.filter((f) => f.severity === 'high').length };
}

// The home folder is where nearly every file lives; spelling it out just
// pushes the part you wanted to read off the end of the field.
function prettyDir(dir) {
  const home = /^\/Users\/[^/]+\//;
  return home.test(dir) ? dir.replace(home, '~/') : dir;
}

function statusFor(which, r, pair) {
  if (which === 'busy') return 'Reading…';
  if (which === 'compare' && pair.length === 2) return 'Comparing two files';
  if (!r) return 'Ready';
  const { all, loud } = tally(r);
  if (loud) return `${loud} ${plural(loud, 'finding', 'findings')} worth a look`;
  if (all) return `${all} minor ${plural(all, 'finding', 'findings')}`;
  return 'Nothing revealing found';
}

function countFields(r) {
  return (r.groups || []).reduce((n, g) => n + g.rows.length, 0);
}

function cell(id, text) {
  const node = $(id);
  node.textContent = text;
  node.classList.toggle('hidden', !text);
}

// `msg` may be a plain string or a hover caption; either way the dot only
// lights when there is something the file gave away.
function setStatus(text, warm) {
  const msg = $('status-msg');
  msg.textContent = '';
  if (warm) {
    const dot = el('span', 'status-dot');
    msg.appendChild(dot);
  }
  msg.appendChild(document.createTextNode(text));
  msg.title = text;
}

function toast(message, bad) {
  const t = $('toast');
  t.textContent = message;
  t.classList.toggle('bad', !!bad);
  t.classList.add('on');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('on'), bad ? 7000 : 3600);
}

// ---------- loading ----------

async function openOne(filePath) {
  const name = filePath.split('/').pop();
  $('busy-name').textContent = name;
  $('busy-status').textContent = '';
  setTitle(name);
  show('busy');

  const res = await window.metapeek.analyzePath(filePath);
  if (!res.ok) {
    show('idle');
    toast(res.error, true);
    return;
  }
  state.current = res.report;
  state.compare = [];
  renderReport(res.report);
  show('sheet');
}

async function openTwo(paths) {
  const [a, b] = paths;
  $('busy-name').textContent = 'Two files';
  $('busy-status').textContent = '';
  setTitle('Comparing');
  show('busy');

  const ra = await window.metapeek.analyzePath(a);
  const rb = await window.metapeek.analyzePath(b);
  if (!ra.ok || !rb.ok) {
    show('idle');
    toast((ra.ok ? rb : ra).error, true);
    return;
  }
  state.compare = [ra.report, rb.report];
  state.current = ra.report;
  renderCompare(ra.report, rb.report);
  show('compare');
}

// A file dragged from somewhere without a real path still has its bytes.
async function openFileObject(file) {
  const p = window.metapeek.pathForFile(file);
  if (p) return openOne(p);

  $('busy-name').textContent = file.name;
  $('busy-status').textContent = '';
  setTitle(file.name);
  show('busy');

  const bytes = new Uint8Array(await file.arrayBuffer());
  const res = await window.metapeek.analyzeBuffer(file.name, bytes);
  if (!res.ok) {
    show('idle');
    toast(res.error, true);
    return;
  }
  state.current = res.report;
  state.compare = [];
  renderReport(res.report);
  show('sheet');
}

// ---------- building blocks ----------

function section(title, tally, opts = {}) {
  const root = el('section', 'sec');
  const head = el('button', 'sec-head');
  head.type = 'button';
  head.appendChild(el('span', 'tri', '›'));
  head.appendChild(el('span', 'sec-title', title));
  if (tally != null && tally !== '') {
    const t = el('span', `sec-tally${opts.tone ? ` ${opts.tone}` : ''}`, String(tally));
    head.appendChild(t);
  }
  const body = el('div', 'sec-body');

  const setOpen = (open) => {
    root.classList.toggle('open', open);
    head.setAttribute('aria-expanded', String(open));
  };
  // Sections start shut. The block above the fold answers the ordinary
  // questions; opening one is how you ask for the reasoning behind it.
  setOpen(opts.open === true);
  head.addEventListener('click', () => setOpen(!root.classList.contains('open')));

  root.appendChild(head);
  root.appendChild(body);
  return { root, body };
}

// A spec-sheet line: label, dotted leader, value. Lines that carry an
// explanation become buttons and reveal it underneath.
function stat(key, value, note, lead) {
  const wrap = el('div');
  const row = el(note ? 'button' : 'div', 'stat');
  if (note) row.type = 'button';

  const k = el('span', 'stat-key', key);
  if (note) k.appendChild(el('span', 'why', '?'));
  row.appendChild(k);
  row.appendChild(el('span', 'lead'));
  row.appendChild(el('span', `stat-val${lead ? ' lead-val' : ''}`, String(value)));
  wrap.appendChild(row);

  if (note) {
    const n = el('p', 'note', note);
    n.classList.add('hidden');
    row.setAttribute('aria-expanded', 'false');
    row.addEventListener('click', () => {
      const open = n.classList.contains('hidden');
      n.classList.toggle('hidden', !open);
      row.setAttribute('aria-expanded', String(open));
    });
    wrap.appendChild(n);
  }
  return wrap;
}

function finding(f, opts = {}) {
  const card = el('button', `find sev-${f.severity || 'low'}`);
  card.type = 'button';

  const top = el('div', 'find-top');
  top.appendChild(el('div', 'find-title', f.title));
  top.appendChild(el('span', 'find-sev', SEV_WORD[f.severity] || ''));
  card.appendChild(top);
  card.appendChild(el('div', 'find-detail', f.detail));

  const more = el('div', 'find-more');
  if (!opts.plain && f.advice) {
    const a = el('div', 'find-advice');
    a.appendChild(el('b', null, 'What to do'));
    a.appendChild(document.createTextNode(f.advice));
    more.appendChild(a);
  }
  if (!opts.plain && f.source) more.appendChild(el('div', 'find-src', `found in ${f.source}`));
  card.appendChild(more);

  card.setAttribute('aria-expanded', 'false');
  card.addEventListener('click', () => {
    const open = !card.classList.contains('open');
    card.classList.toggle('open', open);
    card.setAttribute('aria-expanded', String(open));
  });
  return card;
}

// ---------- report ----------

function renderReport(r) {
  const root = $('sheet');
  root.textContent = '';
  setTitle(r.file.name);

  root.appendChild(header(r));
  root.appendChild(glance(r));

  const built = [
    originSec(r),
    peopleSec(r),
    effortSec(r),
    exposureSec(r),
    oddSec(r),
    timelineSec(r),
    notesSec(r),
    fieldsSec(r),
  ].filter(Boolean);

  built.forEach((sec) => root.appendChild(sec));

  // The footnote says one of two things. Either no cleaned copy can be made
  // of this format at all, or one can, but it will not be the whole story and
  // the reader should know that before pressing the button rather than after.
  const bullets = (intro, items) => {
    const foot = el('div', 'footnote');
    foot.appendChild(el('p', null, intro));
    const list = el('ul');
    items.forEach((x) => list.appendChild(el('li', null, x)));
    foot.appendChild(list);
    root.appendChild(foot);
  };

  if (r.scrub && !r.scrub.supported && r.scrub.reason) {
    bullets(`No cleaned copy can be made of this format. ${r.scrub.reason}`, r.scrub.actions || []);
  } else if (r.scrub && r.scrub.supported && r.scrub.leaves && r.scrub.leaves.length) {
    bullets('A cleaned copy will still carry the things below. They are the document rather than notes about it, '
      + 'and rewriting what somebody wrote is not this tool’s job, so they are left for you:', r.scrub.leaves);
  }

  renderTray(r);
  settle(root);
}

// One entrance, on the sheet as a whole. Nothing here is allowed to gate
// visibility on an animation actually running: a window that is occluded when
// the report lands has its animations throttled, and staggered fade-ins with
// a delay leave real content invisible until it comes forward.
function settle(node) {
  node.classList.remove('settles');
  void node.offsetWidth;
  node.classList.add('settles');
}

function header(r) {
  const head = el('div', 'head');
  head.appendChild(el('h1', 'head-name', r.file.name));

  const meta = el('div', 'head-meta');
  [r.format, fmtBytes(r.file.size), r.producer]
    .filter(Boolean)
    .forEach((s) => meta.appendChild(el('span', null, s)));
  head.appendChild(meta);

  const strip = lifeStrip(r);
  if (strip) strip.forEach((n) => head.appendChild(n));
  return head;
}

// The document's whole life on one line. Ticks light up in order when the
// report lands; hovering one names the event.
function lifeStrip(r) {
  const t = r.timeline;
  if (!t || !t.span || !(t.span.days > 0) || !t.events.length) return null;

  const strip = el('div', 'strip live');
  t.events.forEach((ev) => {
    const tick = el('span', `tick${/this Mac/.test(ev.source || '') ? ' fs' : ''}`);
    tick.style.left = `${(ev.at * 100).toFixed(2)}%`;
    tick.title = `${ev.label} — ${fmtWhen(ev.date)}`;
    strip.appendChild(tick);
  });

  const ends = el('div', 'strip-ends');
  ends.appendChild(el('span', null, fmtDay(t.span.from)));
  ends.appendChild(el('span', null, fmtDay(t.span.to)));
  return [strip, ends];
}

// The block that answers the ordinary questions without anything being
// opened. Everything here is a plain fact with no explanation attached; the
// sections below hold the reasoning, and they all start shut.
function glance(r) {
  const e = r.effort || {};
  const s = r.stats || {};
  const wrap = el('div', 'glance');
  const rows = [];

  const add = (key, value, tone) => {
    if (value == null || value === '') return;
    rows.push([key, String(value), tone]);
  };

  // "no recorded time" is how the duration reads in a sentence; as a value
  // in a column it wants to be a value.
  if (e.humanTime) add('Time spent editing', e.minutes === 0 ? 'None recorded' : e.humanTime);
  if (s.words) add('Words', s.words.toLocaleString());

  // The count of editing sessions is not the finding — how concentrated the
  // text is within them is. A document built up by hand has no session
  // holding much of it; one that arrived in a single operation has one
  // holding nearly all of it. Lead with that share and leave the count to
  // the stat below, which has room to explain what it counts.
  if (e.textSessions && e.largestBlockShare != null) {
    const share = Math.round(e.largestBlockShare * 100);
    add('Largest single sitting', `${share}% of the text`, share >= 90 ? 'hot' : null);
  }
  // The share of the finished text the editing clock cannot account for.
  // Whatever the clock cannot cover was composed somewhere other than here.
  if (e.typedShare != null && s.words && e.minutes > 0) {
    const elsewhere = Math.round((1 - e.typedShare) * 100);
    add('Written elsewhere', elsewhere <= 0 ? 'None of it' : `${elsewhere}%`, elsewhere >= 50 ? 'hot' : null);
  }

  if (e.spanDays != null) {
    add('First to last edit', e.spanDays < 1
      ? 'Same day'
      : `${Math.round(e.spanDays)} ${plural(Math.round(e.spanDays), 'day', 'days')}`);
  }

  const named = r.people.filter((p) => !p.generic);
  if (named.length === 1) add('People', named[0].name);
  else if (named.length > 1) add('People', `${named.length} named`);
  else if (r.people.length) add('People', 'No real names');

  if (r.tools && r.tools.length) add('Tools used', r.tools.map((t) => t.name).join(', '));

  // The headline never hides behind a shut section, and it names what the
  // sign actually shows: "strong signs" on its own tells nobody anything.
  if (r.origin && r.origin.length && r.origin[0].severity !== 'low') {
    add('How it was made', r.origin[0].short, 'hot');
  }

  if (!rows.length) return el('div', 'glance-empty');

  // A file can trip several hot rows at once, and setting them all in display
  // type makes the card shout in three directions. Only the first is given the
  // size; the rest stay coloured, which is enough to find them.
  let spentLead = false;
  rows.forEach(([key, value, tone]) => {
    const line = el('div', 'gl');
    line.appendChild(el('span', 'gl-key', key));
    line.appendChild(el('span', 'lead'));
    let cls = `gl-val${tone ? ` ${tone}` : ''}`;
    if (tone === 'hot' && !spentLead) {
      cls += ' gl-lead';
      spentLead = true;
    }
    line.appendChild(el('span', cls, value));
    wrap.appendChild(line);
  });
  return wrap;
}

// Signs of how the document came to exist. Every one has an innocent reading
// as well as a suspicious one, so the section is headed by what the strongest
// sign actually supports rather than by a verdict.
const MADE_BY = {
  high: 'Strong signs it was not written here',
  medium: 'Some signs it was not written here',
  low: 'Nothing strong, but worth knowing',
};

function originSec(r) {
  const signs = r.origin || [];
  if (!signs.length) return null;

  const worst = signs[0].severity;
  const { root, body } = section('How it was made', signs.length,
    { tone: worst === 'high' ? 'hot' : worst === 'medium' ? 'warm' : null });

  body.appendChild(el('p', 'band', MADE_BY[worst] || ''));
  signs.forEach((s) => body.appendChild(finding(s, { plain: true })));
  return root;
}

function peopleSec(r) {
  if (!r.people.length && !r.emails.length && !r.orgs.length) return null;

  const real = r.people.filter((p) => !p.generic).length;
  const listed = r.people.length + r.emails.length + r.orgs.length;
  const { root, body } = section('People', listed, { tone: real ? 'hot' : null });

  r.people.forEach((person) => {
    const row = el('div', 'who');
    const top = el('div', 'who-top');
    top.appendChild(el('span', 'who-name', person.name));
    top.appendChild(el('span', 'who-role', person.roles.join(' · ')));
    row.appendChild(top);

    const sub = el('p', 'who-sub');
    const work = [];
    if (person.changes) work.push(`${person.changes} tracked ${plural(person.changes, 'change', 'changes')}`);
    if (person.wordsAdded) work.push(`${person.wordsAdded.toLocaleString()} words added`);
    if (person.wordsDeleted) work.push(`${person.wordsDeleted.toLocaleString()} removed`);
    if (work.length) sub.appendChild(el('span', 'work', work.join(' · ')));
    if (person.generic) {
      if (work.length) sub.appendChild(document.createTextNode(' · '));
      sub.appendChild(el('span', 'flag',
        person.tool ? 'the program that wrote the file, not a person' : 'a default, not a real name'));
    }
    if (sub.childNodes.length) row.appendChild(sub);
    if (person.source) row.appendChild(el('p', 'who-src', person.source));
    body.appendChild(row);
  });

  const plainRow = (name, role, source) => {
    const row = el('div', 'who');
    const top = el('div', 'who-top');
    top.appendChild(el('span', 'who-name', name));
    top.appendChild(el('span', 'who-role', role));
    row.appendChild(top);
    if (source) row.appendChild(el('p', 'who-src', source));
    body.appendChild(row);
  };
  r.emails.forEach((e) => plainRow(e.address, 'Sign-in address', e.source));
  r.orgs.forEach((o) => plainRow(o.name, 'Organisation', o.source));

  return root;
}

function effortSec(r) {
  const e = r.effort || {};
  const s = r.stats || {};
  const lines = [];

  if (e.humanTime) {
    lines.push(stat('Time spent editing', e.humanTime,
      'Time the document was actually open and being edited. Thinking with the file closed does not count, and pasted text adds none of it.'));
  }
  if (s.words) lines.push(stat('Words', s.words.toLocaleString()));

  // How much of the finished text the recorded editing time can account for.
  // With no clock at all the answer is always nought, which says nothing;
  // the anomaly list is where a missing clock gets explained.
  if (e.typedShare != null && s.words && e.minutes > 0) {
    const pct = Math.round(e.typedShare * 100);
    lines.push(e.typedShare >= 0.95
      ? stat('Typed here', 'All of it',
        `The ${s.words.toLocaleString()} words fit comfortably inside ${e.humanTime} of editing. Nothing about the pace looks unusual.`, true)
      : stat('Typed here', `${pct}%`,
        `At ${e.composeWpm} words a minute, a generous pace for writing something new, ${e.humanTime} accounts for about ${e.typedWordsPossible.toLocaleString()} of the ${s.words.toLocaleString()} words: one typed word for every ${e.wordsPerTypedWord} in the document. The rest arrived by paste, template or dictation.`, true));
  }
  if (r.trackedWords && r.trackedWords.added) {
    lines.push(stat('Words added, tracked', r.trackedWords.added.toLocaleString(),
      `Measured from the text itself, not estimated.${r.trackedWords.deleted ? ` A further ${r.trackedWords.deleted.toLocaleString()} were deleted and are still recoverable.` : ''}`));
  }
  // How the words are spread across editing sessions, rather than how many
  // sessions the file lists. The count on its own is inflated by IDs that
  // travel with pasted content, so it is left in the raw fields.
  if (e.textSessions && e.bodyChars >= 600) {
    const pct = Math.round((e.largestBlockShare || 0) * 100);
    lines.push(stat('Largest single sitting', `${pct}% of the text`,
      `Every time Word saves a change it mints an ID for that editing session and stamps it on the text you touched. The words here carry ${e.textSessions} different ${plural(e.textSessions, 'stamp', 'stamps')}, and the biggest one covers ${pct}% of them. Text typed over time spreads thinly across many stamps; text pasted, imported or generated arrives under one. A stamp is a save rather than a sitting, so a long afternoon with a dozen saves leaves a dozen of them — which is why the share is the finding here and the count is not.`));
    lines.push(stat('Editing sessions with text still in the file', String(e.textSessions),
      'Sessions whose text was later deleted are not counted, and neither are the session IDs that travel into a file on pasted content. Word\'s own list of them is longer, and is left in the raw fields.'));
  }
  if (e.revisions) lines.push(stat('Times saved', String(e.revisions)));
  if (e.minutesPerSave) lines.push(stat('Average gap between saves', `${e.minutesPerSave} min`));
  if (e.appendedSaves > 0) {
    lines.push(stat('Re-saves left in place', String(e.appendedSaves),
      'Each one left the version before it intact inside the file, so earlier drafts are still in there.'));
  }
  if (s.pages) lines.push(stat(plural(s.pages, 'Page', 'Pages'), String(s.pages)));
  if (s.slides) lines.push(stat(plural(s.slides, 'Slide', 'Slides'), String(s.slides)));
  if (s.sheets) lines.push(stat(plural(s.sheets, 'Sheet', 'Sheets'), String(s.sheets)));
  if (e.spanDays != null && e.spanDays >= 1) {
    lines.push(stat('First to last edit', `${Math.round(e.spanDays)} days`));
  }

  if (!lines.length) return null;
  // The tally is the headline figure, so it only earns its place if it is one.
  const tally = e.humanTime && /\d/.test(e.humanTime) ? e.humanTime : null;
  const { root, body } = section('The work behind it', tally);
  lines.forEach((n) => body.appendChild(n));
  return root;
}

function exposureSec(r) {
  const ex = r.exposure || { band: 'clean' };
  const tone = ex.band === 'high' || ex.band === 'moderate' ? 'hot' : null;
  const { root, body } = section('What it gives away', r.leaks.length || '0', { tone });

  if (!r.leaks.length) {
    body.appendChild(el('p', 'clear',
      'No names, addresses, locations or hidden content were found. That is unusual, and normally means the file has already been cleaned or was made by software that writes nothing personal.'));
    return root;
  }
  body.appendChild(el('p', 'band', BAND_HEADLINE[ex.band]));
  r.leaks.forEach((f) => body.appendChild(finding(f)));
  return root;
}

function oddSec(r) {
  if (!r.anomalies.length) return null;
  const { root, body } = section('What does not add up', r.anomalies.length, { tone: 'warm' });
  r.anomalies.forEach((a) => body.appendChild(finding(a, { plain: true })));
  return root;
}

function timelineSec(r) {
  const t = r.timeline;
  if (!t || !t.events.length) return null;
  const { root, body } = section('Its life so far', t.events.length);

  const list = el('ul', 'events');
  t.events.forEach((ev) => {
    const li = el('li', 'event');
    li.appendChild(el('span', 'event-when', fmtWhen(ev.date)));
    const what = el('span', 'event-what', ev.label);
    if (ev.note) what.appendChild(el('span', 'event-note', ev.note));
    li.appendChild(what);
    list.appendChild(li);
  });
  body.appendChild(list);
  return root;
}

function notesSec(r) {
  const errors = r.errors || [];
  if (!r.notes.length && !errors.length) return null;
  const { root, body } = section('Worth knowing', r.notes.length + errors.length, { tone: errors.length ? 'warm' : null });

  errors.forEach((e) => body.appendChild(finding({
    severity: 'medium',
    title: 'This file could not be read in full',
    detail: e,
  }, { plain: true })));
  r.notes.forEach((n) => body.appendChild(el('p', 'note-line', n)));
  return root;
}

function fieldsSec(r) {
  if (!r.groups.length) return null;
  const total = r.groups.reduce((n, g) => n + g.rows.length, 0);
  const { root, body } = section('Everything found', total);

  r.groups.forEach((g) => {
    const wrap = el('div', 'grp');
    const head = el('button', 'grp-head');
    head.type = 'button';
    head.appendChild(el('span', 'tri', '›'));
    head.appendChild(el('span', 'grp-title', g.title));
    head.appendChild(el('span', 'grp-count', String(g.rows.length)));

    const rows = el('div', 'grp-body');
    g.rows.forEach((row) => {
      const kv = el('div', 'kv');
      kv.appendChild(el('div', 'kv-k', row.label));
      kv.appendChild(el('div', 'kv-v', String(row.value)));
      if (row.explain) kv.appendChild(el('p', 'kv-why', row.explain));
      rows.appendChild(kv);
    });

    const setOpen = (open) => {
      wrap.classList.toggle('open', open);
      head.setAttribute('aria-expanded', String(open));
    };
    setOpen(false);
    head.addEventListener('click', () => setOpen(!wrap.classList.contains('open')));

    wrap.appendChild(head);
    wrap.appendChild(rows);
    body.appendChild(wrap);
  });
  return root;
}

// ---------- tray ----------

function trayButton(label, onClick, key) {
  const b = el('button', `btn${key ? ' btn-key' : ''}`, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

// Open, compare, clean and save all live on the toolbar now, so the tray is
// left with the one action that does not: putting the report on the clipboard.
function renderTray(r) {
  const tray = $('tray');
  tray.textContent = '';
  tray.appendChild(trayButton('Copy report as Markdown', async () => {
    await navigator.clipboard.writeText(toMarkdown(r));
    toast('Report copied as Markdown.');
  }, true));
}

function renderCompareTray() {
  const tray = $('tray');
  tray.textContent = '';
}

// The tray button carries a word and the toolbar button carries a glyph, so
// only the word is worth replacing while the work runs. Swapping the text on
// the toolbar button would throw its icon away.
function markBusy(btn, label) {
  const wasText = !btn.querySelector('svg');
  const had = btn.textContent;
  btn.disabled = true;
  if (wasText) btn.textContent = label;
  return () => {
    btn.disabled = false;
    if (wasText) btn.textContent = had;
  };
}

async function doScrub(r, btn) {
  if (!r.file.path) {
    toast('This file was opened without a location on disk, so it cannot be cleaned.', true);
    return;
  }
  const done = markBusy(btn, 'Cleaning…');
  const res = await window.metapeek.scrubFile(r.file.path);
  done();
  if (res.cancelled) return;
  if (!res.ok) {
    toast(res.error, true);
    return;
  }
  const n = (res.changes || []).length;
  const left = (r.scrub && r.scrub.leaves && r.scrub.leaves.length) || 0;
  const parts = [`Cleaned copy saved as ${res.savedTo.split('/').pop()}`];
  if (n) parts.push(`${n} ${plural(n, 'thing', 'things')} removed`);
  // The count that stays is the half worth saying out loud. On its own,
  // "19 things removed" reads as "there is nothing left in here", and on a
  // marked-up draft that is the opposite of true.
  if (left) parts.push(`${left} left in place, ${left === 1 ? 'it is' : 'they are'} part of the document`);
  toast(`${parts.join('. ')}.`);
  window.metapeek.reveal(res.savedTo);
}

async function doUncover(r, btn) {
  if (!r.file.path) {
    toast('This file was opened without a location on disk, so no copy can be written.', true);
    return;
  }
  const done = markBusy(btn, '');
  const res = await window.metapeek.uncoverFile(r.file.path);
  done();
  if (res.cancelled) return;
  if (!res.ok) {
    toast(res.error, true);
    return;
  }
  const n = res.removed;
  toast(`Copy saved as ${res.savedTo.split('/').pop()}. ${n} ${plural(n, 'box', 'boxes')} taken off, and the original is unchanged.`);
  window.metapeek.reveal(res.savedTo);
}

// ---------- comparison ----------

function renderCompare(a, b) {
  const root = $('compare');
  root.textContent = '';
  setTitle('Two files');

  const head = el('div', 'head');
  head.appendChild(el('h1', 'head-name', 'Two files'));
  const meta = el('div', 'head-meta');
  meta.appendChild(el('span', null, 'A ' + a.file.name));
  meta.appendChild(el('span', null, 'B ' + b.file.name));
  head.appendChild(meta);
  root.appendChild(head);

  root.appendChild(el('p', 'lede', sameOrigin(a, b)));

  const { root: sec, body } = section('Where they differ', null, { open: true });
  const grid = el('div', 'cmp');
  for (const [label, va, vb] of compareRows(a, b)) {
    const differs = String(va) !== String(vb);
    const row = el('div', `cmp-row${differs ? ' differs' : ''}`);
    row.appendChild(el('div', 'cmp-key', label));
    const vals = el('div', 'cmp-vals');
    vals.appendChild(el('span', 'cmp-tag', 'A'));
    vals.appendChild(el('span', 'cmp-v', String(va)));
    vals.appendChild(el('span', 'cmp-tag', 'B'));
    vals.appendChild(el('span', 'cmp-v', String(vb)));
    row.appendChild(vals);
    grid.appendChild(row);
  }
  body.appendChild(grid);
  root.appendChild(sec);

  renderCompareTray();
  settle(root);
}

function names(r) {
  return r.people.map((p) => p.name).sort().join(', ') || '—';
}

function firstTime(r, label) {
  const t = r.times.filter((x) => x.label === label).pop();
  return t ? fmtWhen(t.date) : '—';
}

function compareRows(a, b) {
  const val = (r, f) => (f(r) == null || f(r) === '' ? '—' : String(f(r)));
  return [
    ['Format', val(a, (r) => r.format), val(b, (r) => r.format)],
    ['Size', fmtBytes(a.file.size), fmtBytes(b.file.size)],
    ['People named', names(a), names(b)],
    ['Written with', val(a, (r) => r.producer), val(b, (r) => r.producer)],
    ['Created', firstTime(a, 'Created'), firstTime(b, 'Created')],
    ['Last modified', firstTime(a, 'Last modified'), firstTime(b, 'Last modified')],
    ['Editing time', val(a, (r) => r.effort.humanTime), val(b, (r) => r.effort.humanTime)],
    ['Times saved', val(a, (r) => r.effort.revisions), val(b, (r) => r.effort.revisions)],
    ['Editing sessions', val(a, (r) => r.effort.sessions), val(b, (r) => r.effort.sessions)],
    ['Words', val(a, (r) => r.stats.words), val(b, (r) => r.stats.words)],
    ['First session ID', firstSessionId(a), firstSessionId(b)],
    ['Shared editing sessions', sharedSessions(a, b).length || '—', sharedSessions(a, b).length || '—'],
    ['Exposure', val(a, (r) => BAND_HEADLINE[r.exposure.band]), val(b, (r) => BAND_HEADLINE[r.exposure.band])],
    ['Fingerprint', a.file.sha256.slice(0, 16), b.file.sha256.slice(0, 16)],
  ];
}

function sharedSessions(a, b) {
  if (!a.rsids || !b.rsids) return [];
  const other = new Set(b.rsids);
  return a.rsids.filter((id) => other.has(id));
}

function firstSessionId(r) {
  for (const g of r.groups) {
    const row = g.rows.find((x) => x.label === 'First session ID' || x.label === 'Document ID');
    if (row) return String(row.value);
  }
  return '—';
}

// The strongest evidence two documents share an ancestor. Matching root IDs
// prove a common original, but content moved between documents carries its
// editing-session IDs along, so an overlap catches relationships the root
// ID misses entirely.
function sameOrigin(a, b) {
  if (a.file.sha256 === b.file.sha256) {
    return 'These two files are byte-for-byte identical. Whatever their names say, they are the same file.';
  }
  const ida = firstSessionId(a);
  const idb = firstSessionId(b);
  if (ida !== '—' && ida === idb) {
    return 'These two files carry the same origin ID. One was made from the other, or both came from a common original, no matter how much the text has changed since.';
  }
  const shared = sharedSessions(a, b);
  if (shared.length) {
    return `These two files have different origins but share ${shared.length} editing-session ${plural(shared.length, 'ID', 'IDs')}. That happens when text is moved between documents: the IDs travel with the content. Some of the same writing is in both files.`;
  }
  const sharedPeople = a.people.filter((p) => b.people.some((q) => q.name.toLowerCase() === p.name.toLowerCase()));
  if (sharedPeople.length) {
    return `Both files name ${sharedPeople.map((p) => p.name).join(' and ')}, but they do not share an origin ID, so neither was copied from the other.`;
  }
  return 'These two files share no origin ID and no names in common.';
}

// ---------- export ----------

function toMarkdown(r) {
  const L = [];
  L.push(`# ${r.file.name}`, '');
  L.push(`**${r.format}** · ${fmtBytes(r.file.size)}${r.producer ? ` · written with ${r.producer}` : ''}`, '');

  if (r.origin && r.origin.length) {
    L.push('## How it was made', '', `**${MADE_BY[r.origin[0].severity] || ''}**`, '');
    r.origin.forEach((s) => L.push(`### ${s.title} (${SEV_WORD[s.severity]})`, '', s.detail, ''));
  }

  if (r.people.length || r.emails.length || r.orgs.length) {
    L.push('## Everyone who has touched it', '', '| Name | What they did | Contribution | Found in |', '| --- | --- | --- | --- |');
    r.people.forEach((p) => {
      const work = [];
      if (p.changes) work.push(`${p.changes} tracked changes`);
      if (p.wordsAdded) work.push(`${p.wordsAdded} words added`);
      if (p.wordsDeleted) work.push(`${p.wordsDeleted} removed`);
      L.push(`| ${p.name}${p.generic ? ' *(a default, not a real name)*' : ''} | ${p.roles.join(', ')} | ${work.join(', ') || '—'} | ${p.source || '—'} |`);
    });
    r.emails.forEach((e) => L.push(`| ${e.address} | Sign-in address | — | ${e.source || '—'} |`));
    r.orgs.forEach((o) => L.push(`| ${o.name} | Organisation on the file | — | ${o.source || '—'} |`));
    L.push('');
  }

  if (r.effort && (r.effort.humanTime || r.effort.revisions)) {
    L.push('## The work behind it', '');
    if (r.effort.humanTime) L.push(`- Editing time: ${r.effort.humanTime}`);
    if (r.effort.textSessions) {
      L.push(`- Largest single sitting: ${Math.round((r.effort.largestBlockShare || 0) * 100)}% of the text, out of ${r.effort.textSessions} editing session(s) with text still in the file`);
    }
    if (r.effort.revisions) L.push(`- Times saved: ${r.effort.revisions}`);
    if (r.stats.words) L.push(`- Words: ${r.stats.words.toLocaleString()}`);
    // Mirrors the panel: once the clock comfortably covers the words there is
    // no shortfall to describe, and the ratio inverts into nonsense. It read
    // "one typed word for every 0.1 in the document", which is not a sentence
    // anybody can act on.
    if (r.effort.typedShare != null && r.stats.words && r.effort.minutes > 0) {
      L.push(r.effort.typedShare >= 0.95
        ? `- Typed here: all of it. The ${r.stats.words.toLocaleString()} words fit inside ${r.effort.humanTime} of editing at ${r.effort.composeWpm} wpm.`
        : `- Could have been typed in that time: ${Math.round(r.effort.typedShare * 100)}% (about ${r.effort.typedWordsPossible.toLocaleString()} of the ${r.stats.words.toLocaleString()} words at ${r.effort.composeWpm} wpm; the rest arrived by paste, template or dictation)`);
    }
    if (r.trackedWords && r.trackedWords.added) {
      L.push(`- Words added as tracked changes: ${r.trackedWords.added.toLocaleString()}`);
    }
    L.push('');
  }

  if (r.timeline && r.timeline.events.length) {
    L.push('## Its life so far', '');
    r.timeline.events.forEach((e) => L.push(`- \`${fmtFull(e.date)}\` ${e.label}${e.note ? ` — ${e.note}` : ''}`));
    L.push('');
  }

  if (r.leaks.length) {
    L.push('## What it gives away', '');
    r.leaks.forEach((f) => {
      L.push(`### ${f.title} (${SEV_WORD[f.severity]})`, '', f.detail, '');
      if (f.advice) L.push(`*What to do:* ${f.advice}`, '');
    });
  }

  if (r.anomalies.length) {
    L.push('## What does not add up', '');
    r.anomalies.forEach((a) => L.push(`### ${a.title}`, '', a.detail, ''));
  }

  if (r.notes.length || (r.errors && r.errors.length)) {
    L.push('## Worth knowing', '');
    (r.errors || []).forEach((e) => L.push(`- **Could not be read in full:** ${e}`));
    r.notes.forEach((n) => L.push(`- ${n}`));
    L.push('');
  }

  if (r.groups.length) {
    L.push('## Everything found', '');
    r.groups.forEach((g) => {
      L.push(`### ${g.title}`, '', '| Field | Value |', '| --- | --- |');
      g.rows.forEach((row) => L.push(`| ${row.label} | ${String(row.value).replace(/\|/g, '\\|')} |`));
      L.push('');
    });
  }

  L.push('---', '', `Fingerprint (SHA-256): \`${r.file.sha256}\``, '', 'Read by MetaPeek.');
  return L.join('\n');
}

async function saveReport(kind) {
  const r = state.current;
  if (!r) {
    toast('Open a file first.', true);
    return;
  }
  const text = kind === 'json' ? JSON.stringify(r, null, 2) : toMarkdown(r);
  const res = await window.metapeek.saveText(text, `${r.file.name} — metadata.${kind === 'json' ? 'json' : 'md'}`);
  if (res.ok) toast(`Saved to ${res.savedTo.split('/').pop()}`);
}

// ---------- input ----------

async function pickOne() {
  const paths = await window.metapeek.pickFiles(false);
  if (paths.length) openOne(paths[0]);
}

async function pickCompare() {
  const paths = await window.metapeek.pickFiles(true);
  if (paths.length >= 2) openTwo(paths.slice(0, 2));
  else if (paths.length === 1) openOne(paths[0]);
}

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  const n = e.dataTransfer && e.dataTransfer.items ? e.dataTransfer.items.length : 1;
  $('veil-hint').textContent = n >= 2 ? 'Two files — they will be compared' : 'Release to examine';
  $('veil').classList.add('on');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('veil').classList.remove('on');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('veil').classList.remove('on');
  const files = [...(e.dataTransfer ? e.dataTransfer.files : [])];
  if (!files.length) return;

  if (files.length >= 2) {
    const paths = files.slice(0, 2).map((f) => window.metapeek.pathForFile(f)).filter(Boolean);
    if (paths.length === 2) return openTwo(paths);
    toast('Those two files could not be located on disk. Use Compare instead.', true);
    return;
  }
  openFileObject(files[0]);
});

$('browse').addEventListener('click', pickOne);

// ---------- drawn window controls ----------

// main.js opens the window with frame:false, so these three are the only way
// to minimise, zoom or close it.
bind('w-min', 'click', () => window.metapeek.windowCmd('minimize'));
bind('w-max', 'click', () => window.metapeek.windowCmd('maximize'));
bind('w-close', 'click', () => window.metapeek.windowCmd('close'));

// A frameless title bar loses the system's double-click-to-zoom, which is
// muscle memory on macOS. Put it back.
bind('titlebar', 'dblclick', (e) => {
  if (!e.target.closest('.wctl')) window.metapeek.windowCmd('maximize');
});

function paintMaxButton(maximized) {
  const b = $('w-max');
  if (!b) return;
  b.dataset.tip = maximized ? 'Restore' : 'Zoom';
  b.setAttribute('aria-label', b.dataset.tip);
  b.classList.toggle('is-max', !!maximized);
}
window.metapeek.onWindowState((s) => paintMaxButton(s.maximized));
window.metapeek.isMaximized().then(paintMaxButton);

// ---------- toolbar ----------

// Bind by id, skipping what is not there. The same script runs in the app
// and on the web page, and the web page has no window controls to draw and
// nowhere to reveal a file, so those elements are simply absent rather than
// present and dead.
function bind(id, event, handler) {
  const node = $(id);
  if (node) node.addEventListener(event, handler);
}

bind('t-open', 'click', pickOne);
bind('t-compare', 'click', pickCompare);
bind('t-save', 'click', () => saveReport('md'));
bind('t-uncover', 'click', (e) => {
  if (state.current) doUncover(state.current, e.currentTarget);
});
bind('t-scrub', 'click', (e) => {
  if (state.current) doScrub(state.current, e.currentTarget);
});
bind('t-reveal', 'click', revealCurrent);
bind('loc-field', 'click', revealCurrent);

function revealCurrent() {
  const p = state.current && state.current.file ? state.current.file.path : null;
  if (p) window.metapeek.reveal(p);
  else toast('This file was opened without a location on disk.', true);
}

// ---------- tooltips ----------

// Anything carrying data-tip gets the pale box under the pointer and its
// caption in the status bar, which is where both belonged in 2001.
let tipTimer = null;
let tipOwner = null;

function showTip(node) {
  const text = node.dataset.tip;
  if (!text) return;
  const tip = $('tip');
  tip.textContent = text;
  tip.classList.add('on');
  tip.setAttribute('aria-hidden', 'false');

  // Sit under the control, and stay inside the window rather than running off
  // whichever edge the control happens to be near.
  const r = node.getBoundingClientRect();
  const box = tip.getBoundingClientRect();
  const pad = 6;
  let left = r.left + r.width / 2 - box.width / 2;
  left = Math.max(pad, Math.min(left, window.innerWidth - box.width - pad));
  let top = r.bottom + 6;
  if (top + box.height > window.innerHeight - pad) top = r.top - box.height - 6;
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function hideTip() {
  clearTimeout(tipTimer);
  tipOwner = null;
  const tip = $('tip');
  tip.classList.remove('on');
  tip.setAttribute('aria-hidden', 'true');
  restoreStatus();
}

function restoreStatus() {
  const which = ['sheet', 'compare', 'busy'].find((id) => !$(id).classList.contains('hidden'));
  const r = which === 'sheet' ? state.current : null;
  setStatus(statusFor(which || 'idle', r, state.compare), tally(r).loud > 0);
}

document.addEventListener('mouseover', (e) => {
  const node = e.target.closest('[data-tip]');
  if (!node || node === tipOwner) return;
  if (node.disabled) { hideTip(); return; }
  hideTip();
  tipOwner = node;
  // The status bar answers immediately; the floating box waits, so sweeping
  // across the toolbar does not strobe.
  setStatus(node.dataset.tip, false);
  tipTimer = setTimeout(() => showTip(node), 450);
});

document.addEventListener('mouseout', (e) => {
  const node = e.target.closest('[data-tip]');
  if (node && node === tipOwner && !node.contains(e.relatedTarget)) hideTip();
});

window.addEventListener('blur', hideTip);
document.addEventListener('mousedown', hideTip);

window.metapeek.onMenu((action) => {
  if (action === 'open') pickOne();
  if (action === 'compare') pickCompare();
  if (action === 'save-markdown') saveReport('md');
  if (action === 'save-json') saveReport('json');
  if (action === 'copy-markdown' && state.current) {
    navigator.clipboard.writeText(toMarkdown(state.current));
    toast('Report copied as Markdown.');
  }
});

window.metapeek.onOpenPath((p) => openOne(p));
window.metapeek.onOpenPair((pair) => openTwo(pair));

// Slow reads report progress rather than sitting silent.
window.metapeek.onStatus((text) => { $('busy-status').textContent = text; });
