'use strict';
// Shared shape every parser fills in, plus the vocabulary the UI renders.
// Parsers should never format for display; they record facts and the
// renderer decides how to say them.

const SEV = { info: 0, low: 1, medium: 2, high: 3 };

class Report {
  constructor(file) {
    this.file = file;              // { name, ext, size, path }
    this.format = null;            // human label, e.g. "Word document (.docx)"
    this.formatFamily = null;      // ooxml | odf | ole | pdf | image | unknown
    this.producer = null;          // app that wrote the file, if it says
    this.people = [];              // { name, role, source }
    this.orgs = [];                // { name, source }
    this.emails = [];              // { address, source }
    this.paths = [];               // { value, kind, source }
    this.times = [];               // { label, date, source, note }
    this.effort = {};              // minutes, revisions, sessions, words, pages...
    this.stats = {};               // words, pages, slides, sheets...
    this.groups = [];              // raw field groups for the details table
    this.leaks = [];               // { severity, title, detail, source, advice }
    this.anomalies = [];           // { severity, title, detail }
    this.origin = [];              // how the file was made: { severity, title, detail }
    this.tools = [];               // add-ins and helpers: { name, kind, detail, source }
    this.notes = [];               // neutral observations
    this.contents = [];            // reports on the documents inside an archive
    this.uncover = null;           // set when boxes are covering text that is still there
    this.scrub = { supported: false, reason: null, actions: [] };
    this.errors = [];
  }

  person(name, role, source) {
    const clean = cleanName(name);
    if (!clean) return;
    const existing = this.people.find((p) => p.name.toLowerCase() === clean.toLowerCase());
    if (existing) {
      if (!existing.roles.includes(role)) existing.roles.push(role);
      return;
    }
    this.people.push({ name: clean, roles: [role], source });
  }

  // Attach measured work to someone already on the list.
  contribution(name, { changes = 0, added = 0, deleted = 0 }) {
    const clean = cleanName(name);
    if (!clean) return;
    const p = this.people.find((x) => x.name.toLowerCase() === clean.toLowerCase());
    if (!p) return;
    p.changes = (p.changes || 0) + changes;
    p.wordsAdded = (p.wordsAdded || 0) + added;
    p.wordsDeleted = (p.wordsDeleted || 0) + deleted;
  }

  org(name, source) {
    const clean = cleanName(name);
    if (clean && !this.orgs.some((o) => o.name.toLowerCase() === clean.toLowerCase())) {
      this.orgs.push({ name: clean, source });
    }
  }

  email(address, source) {
    const a = String(address || '').trim().replace(/^mailto:/i, '');
    if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(a) && !this.emails.some((e) => e.address.toLowerCase() === a.toLowerCase())) {
      this.emails.push({ address: a, source });
    }
  }

  path(value, kind, source) {
    const v = String(value || '').trim();
    if (!v) return;
    if (!this.paths.some((p) => p.value === v)) this.paths.push({ value: v, kind, source });
  }

  time(label, date, source, note) {
    const d = toDate(date);
    if (!d) return;
    this.times.push({ label, date: d.toISOString(), source, note: note || null });
  }

  group(title, rows, opts) {
    const kept = rows.filter((r) => r && r.value !== null && r.value !== undefined && r.value !== '');
    if (kept.length) this.groups.push({ title, rows: kept, collapsed: !!(opts && opts.collapsed) });
  }

  leak(severity, title, detail, source, advice) {
    this.leaks.push({ severity, title, detail, source: source || null, advice: advice || null });
  }

  anomaly(severity, title, detail) {
    this.anomalies.push({ severity, title, detail });
  }

  // A sign of how the document came to exist: written by hand, deposited by
  // a script, converted, or dated in a way the software contradicts.
  // `short` is what the sign says in a couple of words, for the summary at
  // the top of the report, where "strong signs" on its own says nothing.
  sign(severity, title, detail, short) {
    this.origin.push({ severity, title, detail, short: short || title });
  }

  // Software that worked on the document alongside the person: an Office
  // add-in, a citation manager, a writing assistant.
  tool(name, kind, detail, source) {
    if (!name) return;
    const existing = this.tools.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      if (detail && !existing.detail) existing.detail = detail;
      return;
    }
    this.tools.push({ name, kind, detail: detail || null, source: source || null });
  }

  note(text) {
    if (text) this.notes.push(text);
  }

  // Called once the parser has finished, before the derived analysis runs.
  // Marks up the people and puts the timeline in order, both of which the
  // derived pass reads.
  finish() {
    // Flag the names that are Office defaults rather than real people, so the
    // interface can say so instead of presenting "Windows User" as a person.
    // A library that wrote the file often signs the author field with its own
    // name; that is a tool, not somebody to warn the reader about.
    this.people.forEach((p) => {
      p.tool = isGeneratorName(p.name);
      p.generic = p.tool || isPlaceholderName(p.name);
    });
    // Chronological, because the derived pass reads the first and last of
    // each label out of this list. Nothing after this point adds a time.
    this.times.sort((a, b) => new Date(a.date) - new Date(b.date));
    return this;
  }

  // Put the three findings lists in worst-first order, which is the order the
  // panel draws them in. This has to run after the derived analysis rather
  // than inside finish(): the leaks that name people, addresses and paths are
  // all added by that later pass, so sorting any earlier left them sitting
  // underneath whatever the parser had already found, and a minor note about
  // custom properties appeared above somebody's name.
  //
  // The sort is stable, so findings of equal severity keep the order they
  // were discovered in.
  rank() {
    const worstFirst = (a, b) => SEV[b.severity] - SEV[a.severity];
    this.leaks.sort(worstFirst);
    this.anomalies.sort(worstFirst);
    this.origin.sort(worstFirst);
    return this;
  }
}

// Placeholders Office and its clones write when nobody filled the field in.
const PLACEHOLDER_NAMES = new Set([
  'user', 'users', 'owner', 'admin', 'administrator', 'unknown', 'none', 'n/a', 'na',
  'windows user', 'microsoft office user', 'microsoft office 用户', 'office user',
  'default', 'guest', 'author', 'anonymous', 'your name', 'student', 'pc',
]);

function cleanName(name) {
  if (name == null) return null;
  const s = String(name).replace(/\u0000/g, '').trim();
  if (!s || s.length > 120) return null;
  return s;
}

function isPlaceholderName(name) {
  return PLACEHOLDER_NAMES.has(String(name || '').trim().toLowerCase());
}

// Libraries that assemble documents without anybody opening an editor. Most
// of them sign the author or producer field with their own name, which is the
// plainest possible statement that no person typed this file into being.
// Some of these have honest interactive uses too, so the wording that quotes
// this list has to stay descriptive rather than accusing.
const GENERATORS = [
  { re: /python-docx|python-pptx|openpyxl|xlsxwriter/i, name: 'a Python document library' },
  { re: /docx4j|apache poi|jasper|itext|pdfbox/i, name: 'a Java document library' },
  { re: /aspose/i, name: 'Aspose' },
  { re: /pandoc/i, name: 'Pandoc' },
  { re: /reportlab|fpdf|tcpdf|dompdf|jspdf|pypdf|weasyprint/i, name: 'a PDF generator library' },
  { re: /wkhtmltopdf|puppeteer|headless ?chrome|skia\/pdf/i, name: 'a headless browser' },
  { re: /^(?:gpt|chatgpt|claude|gemini|copilot)\b/i, name: 'an AI assistant' },
];

// Does this text name one of them? Substring match, for the fields where a
// library signs its work inside a longer string: "Microsoft Word for Office
// 365", "Skia/PDF m118", "produced by wkhtmltopdf 0.12.6".
function generatorBehind(text) {
  const s = String(text || '');
  if (!s) return null;
  const hit = GENERATORS.find((g) => g.re.test(s));
  return hit ? hit.name : null;
}

// Version decoration a product name is allowed to carry: "3.5", "v2", "0.12.6".
const VERSION_WORD = /^v?[\d.\-_]+$/i;

// The same question asked of a person's name, where a substring match is not
// good enough. Several of these tokens are also human names — Claude, Gemini
// and Copilot are all somebody's first name or surname — and getting this
// wrong is expensive in both directions: the person is struck off the report
// as though they were software, and the file is accused of having been
// assembled by a program.
//
// A library signing an author field writes its own name and nothing else:
// "python-docx", "Aspose.Words", "pandoc 3.1.2". A person has a name beside
// it. So every whitespace-separated word has to be either part of the match
// or a version number; one leftover word that reads like a name settles it.
// "Claude 3.5" is the model, "Claude Martin" is a person, and anything
// genuinely ambiguous falls to the person, because naming somebody who is
// there is a smaller mistake than erasing somebody who is.
function isGeneratorName(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  const hit = GENERATORS.find((g) => g.re.test(s));
  if (!hit) return false;
  return s.split(/\s+/).every((word) => hit.re.test(word) || VERSION_WORD.test(word));
}

// A name is "identifying" if it looks like it belongs to a real person
// rather than a default Office string or the library that wrote the file.
function looksIdentifying(name) {
  const s = String(name || '').trim();
  if (!s || isPlaceholderName(s) || isGeneratorName(s)) return false;
  if (/^[\d\s._-]+$/.test(s)) return false;
  return true;
}

function toDate(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) return null;
  // Anything outside this window is a parsing artefact, not a real timestamp.
  const y = d.getUTCFullYear();
  if (y < 1970 || y > 2200) return null;
  return d;
}

// Pull email addresses and Windows/UNC/Mac paths out of arbitrary text or
// binary. Legacy Office files scatter these through their internals.
// These patterns get run over compressed binary reinterpreted as text,
// where a loose pattern matches noise constantly. Keep the character class
// narrow, then validate every hit as something a person could read.
const SEG = "[A-Za-z0-9 ._$()'-]";
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}/g;
const UNC_RE = new RegExp(`\\\\\\\\[A-Za-z][A-Za-z0-9._-]{1,30}\\\\${SEG}{1,50}(?:\\\\${SEG}{1,50}){0,8}`, 'g');
const WINPATH_RE = new RegExp(`[A-Za-z]:\\\\(?:${SEG}{1,50}\\\\){0,8}${SEG}{0,50}`, 'g');
const MACPATH_RE = new RegExp(`/Users/[A-Za-z0-9._-]{1,40}(?:/${SEG}{1,50}){0,8}`, 'g');

// A space is legal in a path but common in prose, so a match that runs past
// the last separator into a sentence gets cut back to the filename.
function trimPathTail(v) {
  const cut = Math.max(v.lastIndexOf('\\'), v.lastIndexOf('/'));
  if (cut === -1) return v.trim();
  const head = v.slice(0, cut + 1);
  const tail = v.slice(cut + 1);
  const space = tail.indexOf(' ');
  return (space === -1 ? v : head + tail.slice(0, space)).trim();
}

// Real paths are mostly letters. Binary that happens to contain a backslash
// is not, so anything that does not read like text is thrown away.
function plausiblePath(v) {
  if (v.length < 8 || v.length > 260) return false;
  if (/[^\x20-\x7e]/.test(v)) return false;
  const letters = (v.match(/[A-Za-z]/g) || []).length;
  if (letters < 5 || letters / v.length < 0.55) return false;
  // Drive letters aside, every segment should read like a name.
  const segments = v.replace(/^[A-Za-z]:/, '').split(/[\\/]/).filter(Boolean);
  if (!segments.length) return false;
  if (segments.some((s) => !/[A-Za-z]{2}/.test(s))) return false;
  if (/[^A-Za-z0-9\\/ ]{3}/.test(v)) return false;
  return true;
}

function plausibleEmail(v) {
  if (v.length < 6 || v.length > 120) return false;
  if (/[^\x20-\x7e]/.test(v)) return false;
  // Compressed streams read as text throw off shapes like "b@l.Ya" all the
  // time. A real address has a local part worth naming, a domain label of at
  // least two characters, and a top-level domain that is all letters.
  const m = /^([^@]+)@([^@]+)$/.exec(v);
  if (!m) return false;
  const [, local, domain] = m;
  if (local.length < 2) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  if (labels.some((l) => l.length < 2)) return false;
  if (!/^[A-Za-z]{2,24}$/.test(labels[labels.length - 1])) return false;
  return (v.match(/[A-Za-z]/g) || []).length / v.length > 0.6;
}

function harvestStrings(text) {
  const out = { emails: [], unc: [], winPaths: [], macPaths: [] };
  const grab = (re, key, check, clean) => {
    const seen = new Set();
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      // Trailing punctuation and separators come off first, so the tail
      // trim sees the real final segment.
      const v = clean(m[0].replace(/[\s.,;:)\]\\/]+$/, ''));
      if (seen.has(v) || !check(v)) continue;
      seen.add(v);
      out[key].push(v);
      if (out[key].length >= 40) break;
    }
  };
  const id = (s) => s;
  grab(EMAIL_RE, 'emails', plausibleEmail, id);
  // A bare host with one short segment is more often noise than a real share.
  grab(UNC_RE, 'unc', (v) => plausiblePath(v) && v.length >= 12, trimPathTail);
  grab(WINPATH_RE, 'winPaths', plausiblePath, trimPathTail);
  grab(MACPATH_RE, 'macPaths', plausiblePath, trimPathTail);
  return out;
}

// Usernames hide inside paths: C:\Users\jsmith\…, /Users/jsmith/…
// Turn a relationship or link target back into readable text.
//
// These are supposed to be percent-encoded, and mostly are, but a literal %
// in a file name ("100%_final.png") is legal and makes decodeURIComponent
// throw. A target that will not decode is still worth showing as it stands.
// Letting the error out used to abandon the whole parse from that point on,
// so a document with one odd link lost its embedded photos and its packaging
// analysis along with it.
function decodeTarget(target) {
  try {
    return decodeURIComponent(target);
  } catch {
    return String(target);
  }
}

function usernameFromPath(p) {
  let m = /[A-Za-z]:\\+Users\\+([^\\\/]{1,40})/i.exec(p) || /\/Users\/([^\/]{1,40})/.exec(p);
  if (m) return m[1];
  m = /[A-Za-z]:\\+Documents and Settings\\+([^\\\/]{1,40})/i.exec(p);
  if (m) return m[1];
  m = /\/home\/([^\/]{1,40})/.exec(p);
  if (m) return m[1];
  return null;
}

module.exports = {
  Report, SEV, isPlaceholderName, looksIdentifying, toDate, harvestStrings,
  usernameFromPath, cleanName, generatorBehind, isGeneratorName, decodeTarget,
};
