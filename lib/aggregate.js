'use strict';
// What a set of documents says that no single one of them does.
//
// A report answers "what is in this file". Read a folder and a different
// question becomes answerable: what runs through all of them. Two of those
// answers cannot be reached any other way.
//
// The first is identity. One file saying "William Parker" is a name. Nineteen
// files saying "Joseph Parker" and six saying "William Parker" is the fact
// that those are one person, which matters to anybody publishing under one of
// the two names and not the other.
//
// The second is ancestry. Word stamps each editing session with a random
// 32-bit id and leaves the whole table in the file, and the ids travel with
// text that is copied between documents. Two files sharing several is
// evidence they have content in common, and it holds where a shared rsidRoot
// does not, because rsidRoot only says which document a file was started from.
//
// Pure: it takes reports and returns a summary. Nothing here reads a file or
// formats anything for a screen.

const { looksIdentifying, usernameFromPath } = require('./report');

// Sharing even one session id is unlikely by chance, since the ids are random
// across 32 bits. Two is the bar anyway: a house style copied between files,
// or a document repeatedly saved from one template, can put a small number of
// ids in common without the text having travelled.
const SHARED_RSIDS = 2;

function tally(entries) {
  const counts = new Map();
  for (const value of entries) {
    if (value == null || value === '') continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

// Which documents have editing-session ids in common, as groups. Every file
// is compared with every other, which is fine for a folder and would need
// rethinking for a disk.
function lineage(reports) {
  const withIds = reports
    .map((r) => ({ name: r.file.name, path: r.file.path, sha: r.file.sha256, ids: new Set(r.rsids || []) }))
    .filter((r) => r.ids.size > 0);

  const links = [];
  for (let i = 0; i < withIds.length; i++) {
    for (let j = i + 1; j < withIds.length; j++) {
      // The same file twice is not shared ancestry. Reading a folder that
      // holds both a document and an archive containing it produced a group
      // pairing the document with itself, listing one name twice and calling
      // it evidence.
      if (withIds[i].sha && withIds[i].sha === withIds[j].sha) continue;
      let shared = 0;
      for (const id of withIds[i].ids) if (withIds[j].ids.has(id)) shared++;
      if (shared >= SHARED_RSIDS) links.push({ a: i, b: j, shared });
    }
  }
  if (!links.length) return [];

  // Anything linked, directly or through another file, belongs in one group.
  const owner = withIds.map((_, i) => i);
  const find = (i) => (owner[i] === i ? i : (owner[i] = find(owner[i])));
  for (const { a, b } of links) owner[find(a)] = find(b);

  const groups = new Map();
  withIds.forEach((file, i) => {
    const key = find(i);
    if (!groups.has(key)) groups.set(key, { files: [], shared: 0, seen: new Set() });
    const g = groups.get(key);
    // A group is a set of documents. The same one read twice, loose in the
    // folder and again inside an archive, is one document and is named once.
    if (file.sha && g.seen.has(file.sha)) return;
    if (file.sha) g.seen.add(file.sha);
    g.files.push(file.name);
  });
  for (const { a, shared } of links) {
    const g = groups.get(find(a));
    g.shared = Math.max(g.shared, shared);
  }

  return [...groups.values()]
    .filter((g) => g.files.length > 1)
    .map((g) => ({ files: g.files.sort(), shared: g.shared }))
    .sort((a, b) => b.files.length - a.files.length);
}

// Names that may belong to one person. A folder of coursework holds a dozen
// names because a dozen people wrote the documents in it, so counting the
// distinct ones says nothing. What says something is two spellings that point
// at the same person, because publishing under one links it to the other.
//
// Two strengths, and they must not be stated alike. "williamparker" and
// "William Parker" reduce to the same letters and are the same name written
// two ways. Sharing a surname is a question, not a fact: two people called
// Parker are common.
const nameKey = (s) => s.toLowerCase().replace(/[^a-z]/g, '');
const surnameOf = (s) => {
  const parts = String(s).trim().split(/\s+/);
  return parts.length > 1 ? parts[parts.length - 1].toLowerCase() : null;
};

// An author field often holds a list rather than a person: a PDF of a book
// carries "Garci R. de Montalvo, Edwin B. Place, and Herbert C. Behm" in one
// string. Reading a surname off the end of that produces a match with the
// last author of an unrelated book, which is worse than saying nothing.
function looksLikeOneName(s) {
  if (/[,;]| and /i.test(s)) return false;
  const words = String(s).trim().split(/\s+/);
  return words.length <= 4;
}

function relatedNames(names) {
  const unique = [...new Set(names)].filter(looksLikeOneName);
  const sameSpelling = [];
  const byKey = new Map();
  for (const n of unique) {
    const k = nameKey(n);
    if (!k) continue;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(n);
  }
  for (const group of byKey.values()) if (group.length > 1) sameSpelling.push(group.sort());

  // An account name arrives with the spaces already gone: "williamparker"
  // beside "William Parker" or "Joseph Parker". It has no surname to read off
  // it, so it is matched by tail against the surnames the other names supply.
  // Four letters minimum, or every name ending in "lee" or "day" collides.
  const known = new Set(unique.map(surnameOf).filter((s) => s && s.length >= 4));
  const surnameFor = (n) => {
    const direct = surnameOf(n);
    if (direct) return direct;
    const squashed = nameKey(n);
    let best = null;
    for (const s of known) {
      if (squashed.length > s.length && squashed.endsWith(s) && (!best || s.length > best.length)) best = s;
    }
    return best;
  };

  // Surnames, counted over names that were not already matched outright.
  const bySurname = new Map();
  for (const n of unique) {
    const s = surnameFor(n);
    if (!s) continue;
    if (!bySurname.has(s)) bySurname.set(s, new Set());
    bySurname.get(s).add(n);
  }
  const sameSurname = [...bySurname.values()]
    .map((set) => [...set].sort())
    .filter((group) => group.length > 1 && !sameSpelling.some((g) => g.join() === group.join()));

  return { sameSpelling, sameSurname };
}

// A document inside an archive is still a document in the folder. Somebody
// asking who appears across a set of files does not mean "except the ones in
// the zip", so the nested reports are counted alongside the loose ones.
function flatten(reports) {
  const out = [];
  const visit = (r) => {
    out.push(r);
    (r.contents || []).forEach(visit);
  };
  reports.forEach(visit);
  return out;
}

function aggregate(topLevel, { lockFiles = [] } = {}) {
  const reports = flatten(topLevel);
  const people = [];
  const accounts = [];
  const emails = [];
  const orgs = [];
  const software = [];
  const shares = [];

  for (const r of reports) {
    // A name that is really a library's name, or an Office default, is not a
    // person and must not be counted as one.
    r.people.filter((p) => looksIdentifying(p.name)).forEach((p) => people.push(p.name));
    r.emails.forEach((e) => emails.push(e.address));
    r.orgs.forEach((o) => orgs.push(o.name));
    if (r.producer) software.push(r.producer);
    for (const p of r.paths) {
      const user = usernameFromPath(p.value);
      if (user && looksIdentifying(user)) accounts.push(user);
      if (p.value.startsWith('\\\\')) shares.push(p.value.split('\\').filter(Boolean)[0]);
    }
  }

  return {
    // What was asked about, and what that turned out to contain.
    files: topLevel.length,
    documents: reports.length,
    people: tally(people),
    // Account names come off file paths and are how the same person shows up
    // squashed to one word, so they belong in the comparison.
    related: relatedNames([...people, ...accounts]),
    accounts: tally(accounts),
    emails: tally(emails),
    orgs: tally(orgs),
    software: tally(software),
    shares: tally(shares),
    lineage: lineage(reports),
    // Not documents, so they are not in reports at all: a lock file is a file
    // whose entire content is the name of whoever had the document open.
    lockFiles: tally(lockFiles.map((l) => l.owner).filter(Boolean)),
    lockFileCount: lockFiles.length,
  };
}

// One line of a folder listing. A full report carries every raw field the
// parser found, and forty of them crossing a bridge to fill a table showing
// eight columns is a cost paid for nothing; opening a row asks for that
// file's report separately.
//
// It lives here rather than in either front end because both of them build
// this list, and a row that means one thing in the app and another on the
// page is worse than no row at all.
function folderRow(report) {
  const e = report.effort || {};
  const worst = (report.origin || [])[0] || null;
  return {
    name: report.file.name,
    path: report.file.path,
    size: report.file.size,
    format: report.format,
    producer: report.producer || null,
    words: (report.stats || {}).words ?? null,
    minutes: e.minutes ?? null,
    humanTime: e.humanTime || null,
    textSessions: e.textSessions ?? null,
    largestBlockShare: e.largestBlockShare ?? null,
    revisions: e.revisions ?? null,
    wordsPerMinute: e.wordsPerMinute ?? null,
    // The named people are what a set of coursework gets compared on: a
    // submission carrying somebody else's name is the whole question.
    people: (report.people || []).filter((p) => !p.generic).map((p) => p.name),
    origin: worst ? { severity: worst.severity, short: worst.short || worst.title } : null,
    originCount: (report.origin || []).length,
    anomalyCount: (report.anomalies || []).length,
    error: null,
  };
}

module.exports = { aggregate, lineage, relatedNames, tally, folderRow, SHARED_RSIDS };
