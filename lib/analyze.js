'use strict';
// Picks a parser, then turns the raw fields into the things a person
// actually wants to know: how much work went in, whether the dates make
// sense, and what the file gives away.
const crypto = require('crypto');
const path = require('path');
const zip = require('./zip');
const ooxml = require('./ooxml');
const odf = require('./odf');
const epub = require('./epub');
const iwork = require('./iwork');
const ole = require('./ole');
const pdf = require('./pdf');
const rtf = require('./rtf');
const image = require('./image');
const svg = require('./svg');
const eml = require('./eml');
const { Report, looksIdentifying, isPlaceholderName, harvestStrings, usernameFromPath, generatorBehind } = require('./report');
const { row } = require('./ooxml');

const OOXML_EXT = new Set(['docx', 'docm', 'dotx', 'dotm', 'xlsx', 'xlsm', 'xltx', 'pptx', 'pptm', 'ppsx', 'potx']);
const ODF_EXT = new Set(['odt', 'ods', 'odp', 'odg', 'ott', 'ots', 'otp']);
const IWORK_EXT = new Set(['pages', 'numbers', 'key']);
const OLE_EXT = new Set(['doc', 'dot', 'xls', 'xlt', 'ppt', 'pps', 'msg']);

function analyze(buf, meta) {
  const ext = (path.extname(meta.name || '').slice(1) || '').toLowerCase();
  const report = new Report({
    name: meta.name || 'file',
    ext,
    size: buf.length,
    path: meta.path || null,
  });
  report.file.sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  if (meta.fs) {
    report.fs = meta.fs;
    // The browser build can only see a modified time, and calling its source
    // "this Mac" would be a guess about a machine we know nothing about.
    const where = meta.fs.source || 'this Mac';
    if (meta.fs.birthtime) report.time('Copy on this computer created', meta.fs.birthtime, where, 'when the file arrived here, not when the document was written');
    if (meta.fs.mtime) report.time('Copy on this computer modified', meta.fs.mtime, where);
  }

  try {
    route(buf, ext, report, meta);
  } catch (err) {
    report.errors.push(`Could not finish reading this file: ${err.message}`);
  }

  report.finish();
  derive(report);
  return report;
}

function route(buf, ext, report, meta) {
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;

  if (isZip) {
    const z = zip.open(buf);
    if (!z) { report.errors.push('This looks like a zip archive but its directory could not be read.'); return; }
    const names = z.names();
    if (names.some((n) => n.startsWith('docProps/')) || OOXML_EXT.has(ext)) return ooxml.parse(z, report);
    if (z.has('meta.xml') || ODF_EXT.has(ext)) return odf.parse(z, report);
    if (z.has('META-INF/container.xml') || ext === 'epub') return epub.parse(z, report);
    if (IWORK_EXT.has(ext) || iwork.looksLikeIwork(z)) return iwork.parse(z, report);
    return genericZip(z, report, meta);
  }
  if (ole.isOle(buf)) return ole.parse(buf, report);
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-' || ext === 'pdf') return pdf.parse(buf, report);
  if (buf.subarray(0, 5).toString('latin1') === '{\\rtf' || ext === 'rtf') return rtf.parse(buf, report);
  // Sniffed rather than trusted to the extension, but only for a file small
  // enough that reading it as text to look is cheap.
  if (ext === 'svg' || (buf.length < 8_000_000 && svg.looksLikeSvg(buf.subarray(0, 4096).toString('utf8')))) {
    return svg.parse(buf, report);
  }
  if (ext === 'eml' || ext === 'mbox' || eml.looksLikeEmail(buf.subarray(0, 8192).toString('utf8'))) {
    return eml.parse(buf, report);
  }
  if (image.sniff(buf)) return imageFile(buf, report);
  return plainFile(buf, report);
}

function imageFile(buf, report) {
  const kind = image.sniff(buf);
  report.formatFamily = 'image';
  report.format = `${kind.toUpperCase()} image`;
  const meta = image.extract(buf) || {};
  const e = meta.exif || {};

  report.producer = e.Software || null;
  if (e.Artist) report.person(e.Artist, 'Listed as the photographer', 'EXIF');
  if (e.Copyright) report.org(e.Copyright, 'EXIF');
  if (e.XPAuthor) report.person(e.XPAuthor, 'Listed as author', 'EXIF');

  const taken = image.exifDate(e.DateTimeOriginal);
  const digitized = image.exifDate(e.DateTimeDigitized);
  const modified = image.exifDate(e.DateTime);
  report.time('Photo taken', taken, 'EXIF');
  report.time('Digitized', digitized, 'EXIF');
  report.time('Last edited', modified, 'EXIF');

  report.group('Camera and capture', [
    row('Camera', [e.Make, e.Model].filter(Boolean).join(' ') || null, 'The device that took the photo, recorded automatically.'),
    row('Lens', [e.LensMake, e.LensModel].filter(Boolean).join(' ') || null),
    row('Software', e.Software, 'The app that last saved the image. Editing apps stamp their name here.'),
    row('Taken', e.DateTimeOriginal, 'The camera clock at the moment of the shot.'),
    row('Camera serial number', e.BodySerialNumber, 'A unique number for that exact camera body. It links every photo that camera has ever taken.'),
    row('Lens serial number', e.LensSerialNumber),
    row('Image ID', e.ImageUniqueID),
    row('Photographer', e.Artist),
    row('Copyright', e.Copyright),
    row('Description', e.ImageDescription),
    row('Comment', e.UserComment || e.XPComment),
  ]);

  if (e.GPSPosition) {
    report.gpsPoints = [{ file: report.file.name, ...e.GPSPosition }];
    report.group('Location', [
      row('Coordinates', `${e.GPSPosition.lat}, ${e.GPSPosition.lon}`),
      row('Altitude', e.GPSAltitude != null ? `${Math.round(e.GPSAltitude)} m` : null),
      row('GPS date', e.GPSDateStamp),
    ]);
    report.leak('high', 'This image records exactly where it was taken',
      `The coordinates ${e.GPSPosition.lat}, ${e.GPSPosition.lon} are stored in the file. That is precise enough to identify a building.`,
      'EXIF GPS',
      'Use the scrub button below, or on iPhone share the photo with Options > Location turned off.');
  }
  if (e.BodySerialNumber || e.LensSerialNumber) {
    report.leak('medium', 'The camera serial number is in this file',
      'Serial numbers tie every photo from that camera together, including ones posted elsewhere.',
      'EXIF', 'Scrubbing the file removes it.');
  }
  if (e.Make || e.Model) {
    report.leak('low', 'The device that took this photo is named',
      `Recorded as ${[e.Make, e.Model].filter(Boolean).join(' ')}.`,
      'EXIF', 'Scrubbing the file removes it.');
  }
  if (meta.xmp) {
    const found = harvestStrings(meta.xmp);
    found.emails.forEach((x) => report.email(x, 'XMP'));
    if (/photoshop:|xmpMM:/.test(meta.xmp)) report.note('This image carries an Adobe XMP block, which usually means it passed through Photoshop or Lightroom.');
  }
  if (meta.text && Object.keys(meta.text).length) {
    report.group('Text chunks', Object.entries(meta.text).map(([k, v]) => row(k, String(v).slice(0, 300))), { collapsed: true });
    Object.entries(meta.text).forEach(([k, v]) => {
      if (/author|artist|owner/i.test(k) && looksIdentifying(v)) report.person(v, `Named in "${k}"`, 'PNG text chunk');
      if (/software|source/i.test(k)) report.producer = report.producer || String(v);
    });
  }

  report.scrub = (kind === 'jpeg' || kind === 'png')
    ? { supported: true, reason: null, actions: ['Remove every EXIF, XMP and text block, keeping the image itself untouched'] }
    : { supported: false, reason: `Rewriting ${kind.toUpperCase()} files is not supported yet.`, actions: ['Open it in Preview and use File > Export to make a clean copy'] };
  return report;
}

// An archive is the unit that gets sent. Listing the names inside it and
// stopping there put the one moment nobody checks out of reach: the documents
// are already handled, so the zip feels handled too.
//
// Limits, because an archive is also the shape a hostile file takes. Depth
// stops a zip of zips, and the two budgets stop a small file that expands to
// fill the machine.
const NEST_MAX_DEPTH = 3;
const NEST_MAX_FILES = 200;
const NEST_MAX_BYTES = 256 * 1024 * 1024;

function genericZip(z, report, meta = {}) {
  report.formatFamily = 'zip';
  report.format = 'Zip archive';
  const stamps = z.entries.map((e) => e.utcModified || e.modified).filter(Boolean);
  report.group('Archive contents', z.names().slice(0, 60).map((n) => {
    const e = z.byName.get(n);
    return row(n, `${(e.size || 0).toLocaleString()} bytes${e.modified ? ` · ${e.modified.toISOString().slice(0, 10)}` : ''}`);
  }), { collapsed: z.names().length > 15 });
  if (stamps.length) {
    report.time('Oldest item inside', new Date(Math.min(...stamps.map(Number))), 'ZIP directory');
    report.time('Newest item inside', new Date(Math.max(...stamps.map(Number))), 'ZIP directory');
  }

  readInside(z, report, meta);
  if (!report.contents.length) {
    report.note('This is a plain zip archive. MetaPeek can read the timestamps of everything inside it, but nothing in it is a document it can read.');
  }
  return report;
}

// Each document inside, read as a document. The reports are kept whole rather
// than folded into this one: the archive has no author of its own, and saying
// it does would be a lie. What it does have is whatever its contents give
// away, and that is said below.
function readInside(z, report, meta) {
  const depth = meta.depth || 0;
  if (depth >= NEST_MAX_DEPTH) return;

  // Shared across the whole nest, so a zip of zips cannot spend the budget
  // once per level.
  const budget = meta.budget || { files: NEST_MAX_FILES, bytes: NEST_MAX_BYTES };

  for (const entry of z.entries) {
    if (budget.files <= 0 || budget.bytes <= 0) { report.nestTruncated = true; break; }
    const name = entry.name;
    // Directory entries, and the metadata a Mac scatters through a zip it
    // makes, which is not what anybody meant to send.
    if (name.endsWith('/') || name.startsWith('__MACOSX/') || name.split('/').pop().startsWith('.')) continue;
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (!READABLE_EXT.has(ext) || name === ext) continue;
    // The declared size is a hint worth taking when it rules an entry out
    // cheaply, but it is written by whoever made the file and can say
    // anything. The budget is therefore also handed to the reader, which
    // enforces it while inflating, where the file cannot argue with it.
    if ((entry.size || 0) > budget.bytes) { report.nestTruncated = true; continue; }

    const data = z.readEntry(entry, budget.bytes);
    if (!data) { report.nestTruncated = true; continue; }
    budget.files -= 1;
    budget.bytes -= data.length;

    const inner = analyze(data, {
      name: name.split('/').pop(),
      path: null,
      depth: depth + 1,
      budget,
    });
    inner.insideAt = name;
    report.contents.push(inner);
  }

  summariseContents(report);
}

// The archive gives away whatever its documents give away.
function summariseContents(report) {
  if (!report.contents.length) return;
  const carrying = report.contents.filter((c) => c.leaks.some((l) => l.severity === 'high' || l.severity === 'medium'));
  const total = report.contents.length;
  report.note(`${total} document${total === 1 ? '' : 's'} inside ${total === 1 ? 'was' : 'were'} read as ${total === 1 ? 'a document' : 'documents'} in their own right.`);
  if (report.nestTruncated) {
    report.note('Not everything inside was opened: the archive is larger or more deeply nested than this will read into.');
  }
  if (!carrying.length) return;

  const worst = carrying.some((c) => c.leaks.some((l) => l.severity === 'high')) ? 'high' : 'medium';
  const names = carrying.slice(0, 4).map((c) => c.insideAt);
  report.leak(worst,
    `${carrying.length} of the ${total} documents in this archive carry something revealing`,
    `${names.join(', ')}${carrying.length > names.length ? `, and ${carrying.length - names.length} more` : ''}. An archive is the unit that gets sent, and once the documents are inside it nobody opens them again to look.`,
    'files inside the archive',
    'Clean them before zipping, rather than cleaning the zip.');
}

function plainFile(buf, report) {
  report.formatFamily = 'unknown';
  const ext = report.file.ext;
  const printable = isMostlyText(buf.subarray(0, 4096));
  report.format = printable ? `Text file${ext ? ` (.${ext})` : ''}` : `Unrecognised file${ext ? ` (.${ext})` : ''}`;

  const text = buf.subarray(0, 2_000_000).toString('latin1');
  const found = harvestStrings(text);
  const paths = [...found.unc, ...found.winPaths, ...found.macPaths];
  paths.forEach((p) => {
    report.path(p, 'found in file contents', 'file contents');
    const u = usernameFromPath(p);
    if (u && looksIdentifying(u)) report.person(u, 'Username inside a stored file path', 'file contents');
  });
  found.emails.forEach((e) => report.email(e, 'file contents'));

  report.group('First bytes', [
    row('Signature', buf.subarray(0, 8).toString('hex').replace(/(..)/g, '$1 ').trim(), 'The first eight bytes, which is how file types are usually identified.'),
    row('Looks like', printable ? 'plain text' : 'binary data'),
  ]);
  report.note(printable
    ? 'Plain text files carry no metadata of their own. Everything shown here comes from the file system and from strings found inside the text.'
    : 'MetaPeek does not recognise this format, so it has fallen back to reading the file system details and scanning for readable strings.');
  report.scrub = { supported: false, reason: 'There is no metadata block to remove from this format.', actions: [] };
  return report;
}

function isMostlyText(b) {
  let printable = 0;
  for (const c of b) if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127)) printable++;
  return b.length > 0 && printable / b.length > 0.9;
}

// --- derived analysis, shared by every format ---

function derive(report) {
  const { effort, stats } = report;
  const created = pickTime(report, 'Created');
  const modified = pickTime(report, 'Last modified');
  const printed = pickTime(report, 'Last printed');

  // Editing effort
  if (effort.minutes != null) {
    effort.humanTime = humanDuration(effort.minutes);
    if (stats.words && effort.minutes > 0) {
      effort.wordsPerMinute = Math.round((stats.words / effort.minutes) * 10) / 10;
    }
    typedShare(report);
    // Editing time is not divided by the session count: that table is an
    // upper bound inflated by inherited IDs, so an "average sitting" built
    // on it would be confidently wrong. Saves are a sounder denominator.
    // One save has no gap to average.
    if (effort.revisions > 1 && effort.minutes > 0) {
      effort.minutesPerSave = Math.round((effort.minutes / effort.revisions) * 10) / 10;
    }
  }
  if (created && modified) {
    effort.spanDays = Math.round((modified - created) / 86400000 * 10) / 10;
  }

  anomalies(report, created, modified, printed);
  origin(report, created, modified);
  exposure(report);
  // Nothing adds a finding past this point, so this is where they can be put
  // in order. The summary below reads the worst of each list.
  report.rank();
  report.summary = summarize(report, created, modified);
  report.timeline = buildTimeline(report);
  dedupe(report);
}

// Anything promoted into a panel of its own is dropped from the raw field
// list, so "Everything found" holds what you cannot see anywhere else.
function dedupe(report) {
  const drop = new Set();
  if (report.people.length) {
    ['Author', 'Last saved by', 'First author', 'Manager', 'Listed as manager'].forEach((l) => drop.add(l));
  }
  if (report.orgs.length) drop.add('Company');
  if (report.producer) drop.add('Written with');
  if (report.effort.minutes != null) drop.add('Editing time');
  if (report.effort.revisions != null) {
    drop.add('Revision number');
    drop.add('Save count');
  }
  // The session counts stay in the raw list. They are no longer shown as a
  // figure of their own, because the size of the table says nothing useful
  // on its own, but they are still the evidence behind the deposit measure.
  if (report.stats.words != null) drop.add('Words');
  if (report.stats.pages != null) drop.add('Pages');
  if (report.stats.slides != null) drop.add('Slides');

  report.groups = report.groups
    .map((g) => ({ ...g, rows: g.rows.filter((r) => !drop.has(r.label)) }))
    .filter((g) => g.rows.length);
}

// Composing prose while thinking about it, not copy-typing. Transcription
// runs 60+ wpm; writing something new sustains far less, and this figure is
// deliberately generous so the "could have been typed" number errs high.
const COMPOSE_WPM = 25;

// How much of the finished text could plausibly have been typed in the time
// the file says it was edited for. Everything above that arrived some other
// way: pasted, dictated, generated, or inherited from a template.
function typedShare(report) {
  const { effort, stats } = report;
  if (!stats.words || effort.minutes == null) return;
  const plausible = effort.minutes * COMPOSE_WPM;
  effort.composeWpm = COMPOSE_WPM;
  effort.typedWordsPossible = Math.round(plausible);
  effort.typedShare = Math.max(0, Math.min(1, plausible / stats.words));
  effort.wordsPerTypedWord = plausible > 0
    ? Math.round((stats.words / plausible) * 10) / 10
    : null;
}

function pickTime(report, label) {
  const hit = report.times.filter((t) => t.label === label).pop();
  return hit ? new Date(hit.date) : null;
}

function anomalies(report, created, modified, printed) {
  const now = Date.now();
  const { effort, stats } = report;

  for (const t of report.times) {
    if (new Date(t.date).getTime() > now + 86400000) {
      report.anomaly('high', 'A date in this file is in the future',
        `"${t.label}" is recorded as ${t.date.slice(0, 10)}. Either the clock on the machine that wrote it was wrong, or the date was changed deliberately.`);
      break;
    }
  }
  if (created && modified && modified < created - 60000) {
    report.anomaly('high', 'The file was modified before it was created',
      `Modified ${modified.toISOString().slice(0, 10)}, created ${created.toISOString().slice(0, 10)}. This happens when a file is copied from a template, when a clock is wrong, or when dates have been edited.`);
  }
  if (printed && modified && printed > new Date(modified.getTime() + 86400000)) {
    report.anomaly('medium', 'The file was printed after it was last saved',
      'Someone opened and printed it without saving. Harmless on its own, but it does place a person at the file after the last edit.');
  }
  // A PDF exported from anything has identical stamps by nature, so this
  // only says something for formats that are edited in place.
  if (report.formatFamily !== 'pdf' && created && modified && Math.abs(modified - created) < 2000 && (effort.revisions || 0) > 1) {
    report.anomaly('medium', 'Created and modified at the same moment',
      'The two timestamps are identical even though the file reports several saves. That is the signature of a file produced by an export or a conversion rather than written by hand.');
  }
  if (effort.minutes != null && effort.minutes > 6000) {
    report.anomaly('low', 'A very large editing time',
      `${humanDuration(effort.minutes)} of recorded editing. This usually means the document was left open in the background for days rather than actively worked on.`);
  }

  // The editing clock cannot run longer than the calendar allows. Word only
  // counts foreground minutes and rounds each session up, so the test needs
  // room to breathe before it means anything.
  if (effort.minutes > 0 && created && modified) {
    const spanMinutes = (modified - created) / 60000;
    if (spanMinutes >= 0 && effort.minutes > spanMinutes * 1.5 + 30) {
      report.anomaly('high', 'The clock and the calendar disagree',
        `The file records ${humanDuration(effort.minutes)} of editing, but only ${humanDuration(Math.round(spanMinutes))} passed between the moment it was created and the moment it was last saved. A document cannot be edited for longer than it has existed, so one of these dates has been changed, or the file inherited its creation date from a template.`);
    }
  }

  // A version of Word that did not exist yet cannot have made the file.
  const claimed = wordEra(report.appVersion);
  if (claimed && created && created < claimed.released) {
    report.anomaly('high', 'It was made by software newer than its own dates',
      `The file says it was written with ${claimed.name}, which was not released until ${claimed.released.toISOString().slice(0, 10)}. Its creation date reads ${created.toISOString().slice(0, 10)}. Either the date was set back deliberately, or the document was built on a template whose creation date was never replaced.`);
  }

  if (report.packaging) {
    const { earliest, latest } = report.packaging;
    const flattened = !!earliest && earliest.startsWith('1980-01-01');
    if (!flattened && latest && modified) {
      const gap = Math.abs(new Date(latest) - modified);
      if (gap > 7 * 86400000) {
        report.anomaly('medium', 'The two sets of dates in this file disagree',
          `The properties say it was last modified ${modified.toISOString().slice(0, 10)}, but the parts inside it were written ${new Date(latest).toISOString().slice(0, 10)}. When these drift apart, the visible dates have usually been changed while the internal ones were missed.`);
      }
    }
  }

  // Two different names on the file
  const creator = report.people.find((p) => p.roles.includes('Created by'));
  const saver = report.people.find((p) => p.roles.includes('Last saved by'));
  if (creator && saver && creator.name.toLowerCase() !== saver.name.toLowerCase()) {
    report.anomaly('info', 'The file changed hands',
      `Created by ${creator.name}, last saved by ${saver.name}. The document was passed between at least two accounts.`);
  }
}

// Word releases, for checking a file's dates against the software that
// claims to have written it.
const WORD_ERAS = [
  { v: '11', name: 'Word 2003', released: '2003-11-01' },
  { v: '12', name: 'Word 2007', released: '2007-01-30' },
  { v: '14', name: 'Word 2010', released: '2010-06-15' },
  { v: '15', name: 'Word 2013', released: '2013-01-29' },
  { v: '16', name: 'Word 2016 or later', released: '2015-09-22' },
];

function wordEra(appVersion) {
  const m = /^(\d{1,2})\./.exec(String(appVersion || ''));
  if (!m) return null;
  const era = WORD_ERAS.find((e) => e.v === m[1]);
  return era ? { name: era.name, released: new Date(era.released) } : null;
}

// The stamp python-docx's bundled template carries. A file generated from it
// keeps the date unless the script sets one, which most do not.
const PYTHON_DOCX_STAMP = '2013-12-23T23:15:00.000Z';

const plural = (n, one, many) => (n === 1 ? one : many);

// How the document came to exist. These are signs, not verdicts: every one
// of them has an innocent explanation as well as a suspicious one, and the
// wording has to carry both.
function origin(report, created, modified) {
  const { effort, stats } = report;

  // 1. Does anything in the file name the tool that wrote it?
  //
  // The fields that describe software are matched loosely, because a library
  // usually signs its work inside a longer string. Author fields are matched
  // through p.tool, which is the strict whole-name test: a person called
  // Claude or Gemini must not be read as the software they share a name with.
  const toolFields = [report.producer];
  for (const g of report.groups) {
    for (const r of g.rows) {
      if (/^(Comments|Description|Producer|Creator tool|Written with|Created with|Generator)$/.test(r.label)) {
        toolFields.push(String(r.value));
      }
    }
  }
  const tool = toolFields.map(generatorBehind).find(Boolean)
    || report.people.filter((p) => p.tool).map((p) => generatorBehind(p.name)).find(Boolean);
  if (tool) {
    report.sign('high', 'A program assembled this file, not an editor',
      `The file names ${tool} in its own properties. Libraries like this build a document from instructions; nobody opened it, typed into it and saved it. That is normal for a report produced by a system, and it is also what a document written by an AI assistant and exported for you looks like.`,
      'Built by a program');
  }

  // 2. The template stamp that scripted Word files carry.
  if (created && created.toISOString() === PYTHON_DOCX_STAMP) {
    report.sign('high', 'It carries a template stamp, not a real creation date',
      'The creation date is 23 December 2013 at 23:15 exactly, which is the date baked into the blank template that the python-docx library ships with. Every file built from that template claims the same moment. Whatever this document says about when it was created, it was made later, by a script.',
      'Template creation date');
  }

  // 3. Word keeps a running count of words and characters. A generator that
  //    copies a template never updates them.
  if (report.formatFamily === 'ooxml' && effort.bodyChars > 400 && stats.words === 0) {
    report.sign('high', 'Word’s own counters were never updated',
      `The properties claim nought words and nought characters, while the document holds ${effort.bodyChars.toLocaleString()} characters of text. Word recounts on every save, so these zeroes mean the file was written straight to disk by something that copied a blank template and filled in the body without touching the bookkeeping.`,
      'Word counters untouched');
  }

  // 4. Where the text sits across editing sessions. Measured against real
  //    documents, hand-written files keep their largest block under about
  //    three quarters of the text; pasted and generated ones sit at 90% and
  //    up. Nothing is said about the wide middle, because nothing certain
  //    can be.
  // Somebody who opens Word, writes for two hours and saves once leaves a
  // single session behind too. The clock tells the two cases apart: if the
  // recorded editing time can account for the words, one session means one
  // sitting, and there is nothing to report.
  const clockCoversIt = effort.typedShare != null && effort.typedShare >= 0.95;

  if (effort.bodyChars >= 600 && effort.textSessions && !clockCoversIt) {
    const pct = Math.round((effort.largestBlockShare || 0) * 100);
    if (effort.textSessions === 1) {
      report.sign('high', 'All of the text arrived in one operation',
        'Word tags every run of text with the editing session that produced it, and every word here carries the same tag. The document was not written in this file: the text was pasted, imported or generated in one action. Typing even a short document by hand leaves several tags behind.',
      'Text arrived in one block');
    } else if (pct >= 90) {
      report.sign('medium', 'Nearly all of the text arrived in one go',
        `${pct}% of the text carries a single editing-session tag, with ${effort.textSessions - 1} later ${plural(effort.textSessions - 1, 'session', 'sessions')} accounting for the rest. That is the pattern of writing done elsewhere, dropped in whole, then tidied.`,
        'Most text in one block');
    }
  }

  // 5. Word stamps every session it saves. No stamps at all means no Word.
  if (report.formatFamily === 'ooxml' && report.app === 'word'
    && !(effort.sessions > 0) && !report.privacyStripped
    && report.producer && /Word/i.test(report.producer)) {
    report.sign('high', 'It claims to be a Word file but Word never saved it',
      'Word stamps every editing session with an ID and leaves them all in the file. There are none here, while the file still says it was written with Word. That is what a document built by a script or an online converter looks like.',
      'Word never saved it');
  }

  // 6. Word blanks the timestamps on the parts inside a document, so a real
  //    one means something else packed the file.
  if (report.formatFamily === 'ooxml' && report.packaging) {
    const { earliest, latest } = report.packaging;
    if (latest && !(earliest || '').startsWith('1980-01-01')) {
      report.sign('medium', 'The package was not assembled by Word',
        `Word blanks the timestamps on the parts inside a document. This file has real ones, dated ${new Date(latest).toISOString().slice(0, 10)}, which means it was written or rewritten by something else: LibreOffice, an online converter, a script, or a zip tool.`,
        'Not packaged by Word');
    }
  }

  // 7. The editing clock against the text it is supposed to account for.
  //    A zero clock is common on files that were genuinely edited, so the
  //    text's own spread across sessions overrules it when it is convincing.
  //    A file whose privacy setting is on had its clock reset on purpose, so
  //    a zero there is the setting working, not a sign of anything.
  const reallyEdited = effort.textSessions >= 5 && (effort.largestBlockShare || 1) < 0.85;
  if (effort.minutes === 0 && !reallyEdited && !report.privacyStripped
    && (stats.words > 100 || effort.bodyChars > 600)) {
    report.sign('medium', 'The editing clock reads zero',
      'No editing time was recorded at all. Word starts counting the moment a document is opened, so a file genuinely written in Word carries minutes on the clock even when it was written quickly.',
      'No editing time recorded');
  } else if (effort.minutes > 0 && stats.words > 400 && effort.minutes <= 2) {
    report.sign('medium', 'Almost no editing time for this much text',
      `${stats.words.toLocaleString()} words against ${effort.minutes} minute${effort.minutes === 1 ? '' : 's'} on the clock. Pasted text adds nothing to the clock, so the words were almost certainly written somewhere else.`,
      'Text outruns the clock');
  } else if (effort.wordsPerMinute > 60) {
    report.sign('low', 'The text outruns the time it was written in',
      `${effort.wordsPerMinute} words for every minute of recorded editing. Sustained composition rarely passes 25, and even copy-typing rarely passes 60, so some of this text came from elsewhere.`,
      'Text outruns the clock');
  }

  // 8. A writing assistant is not a generator, but it does mean some of the
  //    wording was chosen by software rather than by the person.
  const writing = report.tools.filter((t) => t.kind === 'writing' || t.kind === 'addin');
  if (writing.some((t) => /grammarly/i.test(t.name))) {
    report.sign('low', 'Grammarly was open on this document',
      'Grammarly leaves its document ID in the file. It is used by a great many people for spelling and punctuation alone, so this says nothing on its own. It is worth knowing only because its newer versions rewrite sentences and draft whole paragraphs, and none of that changes any of the other numbers here.',
      'Grammarly was used');
  }

  // 9. Supporting detail only: the XML dialect the package was written in.
  if (report.xmlQuoting === 'single' && report.origin.length) {
    report.sign('low', 'The XML inside was not written by Office',
      'Office quotes its XML declarations one way and Python\'s XML library quotes them another. This file uses the second style, which is what document-generating scripts produce.',
      'XML not written by Office');
  }
}

// Advice is only useful if it names the program the file actually came from.
function nameAdvice(report) {
  switch (report.formatFamily) {
    case 'ooxml':
      return 'In Word, Excel or PowerPoint: File > Info > Check for Issues > Inspect Document, then remove Document Properties and Personal Information. Or use the cleaned copy button below.';
    case 'ole':
      return 'Save the file as a modern .docx or .xlsx first, then run the Document Inspector on that copy. The 1997-era format keeps far more than the Inspector can reach.';
    case 'odf':
      return 'In LibreOffice: File > Properties > General, then Reset Properties, and tick "Apply user data" off before saving. Or use the cleaned copy button below.';
    case 'pdf':
      return 'In Acrobat: Tools > Redact > Sanitize Document. In Preview on Mac, File > Export as PDF makes a fresh copy without the author field.';
    case 'image':
      return 'Use the cleaned copy button below, which strips the metadata and leaves the picture untouched.';
    case 'rtf':
      return 'Open it in Word and save as .docx, then clean that copy.';
    default:
      return 'Re-save the file from the program that made it, and clear the author field in its document properties.';
  }
}

function exposure(report) {
  // People whose names are real rather than Office defaults.
  const named = report.people.filter((p) => looksIdentifying(p.name));
  const placeholders = report.people.filter((p) => isPlaceholderName(p.name));

  if (named.length) {
    report.leak('high', `${named.length === 1 ? 'A name is' : `${named.length} names are`} attached to this file`,
      `${named.map((p) => `${p.name} (${p.roles.join(', ').toLowerCase()})`).join('; ')}. Names in a document come from the account the software is signed in to, so they are usually a real full name whether or not anyone typed it.`,
      'document properties',
      nameAdvice(report));
  } else if (placeholders.length) {
    report.note(`The author fields hold generic values (${placeholders.map((p) => p.name).join(', ')}) rather than a real name.`);
  }

  if (report.emails.length) {
    report.leak('high', `${report.emails.length} email address${report.emails.length === 1 ? '' : 'es'} stored in the file`,
      report.emails.slice(0, 6).map((e) => e.address).join(', ') + (report.emails.length > 6 ? ` and ${report.emails.length - 6} more` : ''),
      report.emails[0].source, 'These are usually work accounts, and they are enough to identify the organisation.');
  }

  const userPaths = report.paths.filter((p) => usernameFromPath(p.value));
  const sharePaths = report.paths.filter((p) => p.value.startsWith('\\\\'));
  if (userPaths.length) {
    const users = [...new Set(userPaths.map((p) => usernameFromPath(p.value)))];
    report.leak('medium', 'A computer account name is stored in the file',
      `File paths inside this document contain the account name${users.length === 1 ? '' : 's'} ${users.join(', ')}. Paths get saved whenever something is linked rather than embedded.`,
      userPaths[0].source, 'Re-insert linked content as an embedded copy.');
  }
  if (sharePaths.length && !userPaths.length) {
    report.leak('medium', 'An internal network location is named in the file',
      `${sharePaths.slice(0, 3).map((p) => p.value).join(', ')}. Server names map out an internal network, which is exactly what someone probing an organisation wants.`,
      sharePaths[0].source, 'Break the links before sending the file outside.');
  }
  if (report.orgs.length) {
    report.leak('low', 'An organisation name is attached to this file',
      `${report.orgs.map((o) => o.name).join(', ')}. Office fills this in from the installation, so it stays on files people write at home for years afterwards.`,
      report.orgs[0].source, 'Clear it in File > Info > Properties.');
  }

  // The band is set by the worst finding, and only then nudged upwards by how
  // many there are.
  //
  // It used to be a plain weighted sum, which made a single high finding score
  // 3 and land in the same band as three trivial ones. On one Desktop that put
  // 93 files with a name in them, tax returns among them, under the word
  // "low", directly above a list beginning "HIGH". The headline is the only
  // part most people read, so it cannot disagree with the findings under it.
  //
  // A sum also rewards formats that are simply chattier: a .docx emits more
  // findings than a PDF carrying exactly the same facts, which made the bands
  // incomparable across formats while looking as though they were not.
  const weight = { high: 3, medium: 2, low: 1, info: 0 };
  const score = report.leaks.reduce((n, l) => n + (weight[l.severity] || 0), 0);
  const counts = {
    high: report.leaks.filter((l) => l.severity === 'high').length,
    medium: report.leaks.filter((l) => l.severity === 'medium').length,
    low: report.leaks.filter((l) => l.severity === 'low').length,
  };

  // The top band is held back for a file that is unusual, because a word
  // every second document earns is not information. A name in the author
  // field is a high finding and it is also the single most common fact about
  // a document there is: 156 of the 301 files on one Desktop had one and
  // nothing else worth saying. Those are "moderate". "High" means a name and
  // something else: the addresses, the account behind the paths, the covered
  // text. That is the file actually worth stopping over.
  let band;
  if (!counts.high && !counts.medium && !counts.low) band = 'clean';
  else if (counts.high >= 2 || (counts.high && counts.medium)) band = 'high';
  else if (counts.high) band = 'moderate';
  else if (counts.medium >= 3) band = 'high';
  else if (counts.medium) band = 'moderate';
  else band = counts.low >= 3 ? 'moderate' : 'low';

  report.exposure = { score, band, counts };
}

const BAND_LINE = {
  clean: 'This file gives away very little about whoever made it.',
  low: 'This file gives away a little about whoever made it.',
  moderate: 'This file carries a fair amount about the people and machines behind it.',
  high: 'This file carries a lot about the people and machines behind it.',
};

function summarize(report, created, modified) {
  const out = [];
  const { effort, stats } = report;
  const named = report.people.filter((p) => looksIdentifying(p.name));

  // Sentence 1: who and what.
  //
  // An archive has no author of its own, so reading its empty author field
  // out loud says "no personal name is recorded" over the top of four
  // documents inside that are full of them. What it holds is the answer.
  const noun = kindNoun(report);
  if (report.contents.length) {
    const inside = [...new Set(report.contents.flatMap((c) => c.people.filter((p) => looksIdentifying(p.name)).map((p) => p.name)))];
    if (inside.length) {
      const shown = inside.slice(0, 3).join(', ');
      out.push(`The documents inside name ${inside.length === 1 ? 'one person' : `${inside.length} people`}: ${shown}${inside.length > 3 ? `, and ${inside.length - 3} more` : ''}.`);
    } else {
      out.push('No personal name is recorded in any of the documents inside.');
    }
  } else if (named.length === 1) {
    out.push(`One name is attached to this ${noun}: ${named[0].name}, ${named[0].roles.join(' and ').toLowerCase()}.`);
  } else if (named.length > 1) {
    out.push(`This ${noun} has passed through ${named.length} pairs of hands: ${named.map((p) => p.name).join(', ')}.`);
  } else {
    out.push(`No personal name is recorded in this ${noun}.`);
  }

  // Sentence 2: effort.
  if (effort.minutes != null && effort.minutes > 0) {
    const parts = [`It was worked on for about ${humanDuration(effort.minutes)}`];
    if (effort.sessions && effort.sessions > 1) parts.push(`across ${effort.sessions} editing sessions`);
    else if (effort.revisions && effort.revisions > 1) parts.push(`over ${effort.revisions} saves`);
    if (effort.spanDays != null && effort.spanDays >= 1) parts.push(`spanning ${humanSpan(effort.spanDays)}`);
    out.push(`${parts.join(', ')}.`);
  } else if (report.formatFamily === 'pdf') {
    out.push(effort.appendedSaves > 0
      ? `It has been edited and re-saved ${effort.appendedSaves} time${effort.appendedSaves === 1 ? '' : 's'} since it was first written, and each earlier version is still inside it.`
      : 'It was written once and never re-saved. PDFs do not record editing time, so there is no measure of effort here.');
  } else if (effort.revisions) {
    out.push(`It has been saved ${effort.revisions} time${effort.revisions === 1 ? '' : 's'}, but no editing time was recorded.`);
  }

  // Sentence 3: dates.
  if (created && modified) {
    out.push(`Written ${friendlyDate(created)}, last touched ${friendlyDate(modified)}.`);
  } else if (modified) {
    out.push(`Last touched ${friendlyDate(modified)}.`);
  }

  // Sentence 4: exposure.
  if (report.exposure) {
    const worst = report.leaks.filter((l) => l.severity === 'high');
    out.push(worst.length
      ? `${BAND_LINE[report.exposure.band]} The most exposed part: ${lowerFirst(worst[0].title)}.`
      : BAND_LINE[report.exposure.band]);
  }
  if (report.anomalies.some((a) => a.severity === 'high' || a.severity === 'medium')) {
    const a = report.anomalies.find((x) => x.severity === 'high') || report.anomalies[0];
    out.push(`Something here does not add up: ${lowerFirst(a.title)}.`);
  }
  return out;
}

function buildTimeline(report) {
  // Collapse to one entry per distinct label+day so the strip stays readable.
  const seen = new Map();
  for (const t of report.times) {
    const key = `${t.label}@${t.date.slice(0, 16)}`;
    if (!seen.has(key)) seen.set(key, t);
  }
  const events = [...seen.values()].sort((a, b) => new Date(a.date) - new Date(b.date));
  if (events.length < 2) return { events, span: null };
  const first = new Date(events[0].date);
  const last = new Date(events[events.length - 1].date);
  return {
    events: events.map((e) => ({
      ...e,
      // Position along the strip, 0 to 1.
      at: last - first > 0 ? (new Date(e.date) - first) / (last - first) : 0,
    })),
    span: { from: first.toISOString(), to: last.toISOString(), days: Math.round((last - first) / 86400000 * 10) / 10 },
  };
}

function humanDuration(minutes) {
  if (minutes == null) return null;
  if (minutes === 0) return 'no recorded time';
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h < 24) return m ? `${h} hour${h === 1 ? '' : 's'} ${m} minute${m === 1 ? '' : 's'}` : `${h} hour${h === 1 ? '' : 's'}`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ${h % 24} hour${h % 24 === 1 ? '' : 's'}`;
}

function humanSpan(days) {
  if (days < 1) return 'less than a day';
  if (days < 14) return `${Math.round(days)} days`;
  if (days < 60) return `${Math.round(days / 7)} weeks`;
  if (days < 730) return `${Math.round(days / 30)} months`;
  return `${Math.round(days / 365)} years`;
}

function friendlyDate(d) {
  const s = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const days = (Date.now() - d) / 86400000;
  // A date that has not happened yet is not "today". Rounding it to today
  // put "Written today" directly above the finding that says the date is in
  // the future, which reads as the report contradicting itself.
  if (days < 0) return s;
  if (days < 1) return 'today';
  if (days < 2) return 'yesterday';
  return s;
}

const lowerFirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);

// A short, natural word for the thing, so sentences read like sentences.
function kindNoun(report) {
  const f = String(report.format || '');
  if (report.formatFamily === 'pdf') return 'PDF';
  if (report.formatFamily === 'image') return 'image';
  if (/workbook|spreadsheet/i.test(f)) return 'spreadsheet';
  if (/presentation|slideshow/i.test(f)) return 'presentation';
  if (/template/i.test(f)) return 'template';
  if (/Word|text|Rich Text/i.test(f)) return 'document';
  if (/zip/i.test(f)) return 'archive';
  return 'file';
}

// Extensions worth opening when something hands over a whole folder rather
// than a file. Routing is by content, not by name, so this is only a filter
// on what to bother reading: anything here is a format with metadata to find.
// Kept beside the sets it is built from so the two cannot drift.
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'tif', 'tiff', 'heic', 'webp']);
// "zip" is here because an archive is now opened and the documents in it are
// read, so a zip sitting in a folder is worth as much attention as a loose
// document. It is also how an archive inside an archive gets followed.
const READABLE_EXT = new Set([
  ...OOXML_EXT, ...ODF_EXT, ...OLE_EXT, ...IMAGE_EXT, ...IWORK_EXT, 'pdf', 'rtf', 'zip', 'svg', 'eml', 'epub',
]);

module.exports = { analyze, humanDuration, READABLE_EXT };
