#!/usr/bin/env node
'use strict';
// The terminal front end. Same engine as the window, no Electron.
//
// It exists for two jobs. One is looking at a file without opening an app.
// The other is standing in a pipeline: a pre-commit hook or a CI step that
// refuses a document carrying a name, an address or an editing history into
// a repository that is about to be public. That second job is what --fail-on
// and the exit codes are for, and it is why one unreadable file has to be
// reported rather than allowed to end the run.

const fs = require('fs');
const path = require('path');
const { analyze, READABLE_EXT } = require('../lib/analyze');
const { readResilient, describeReadError, isEvicted } = require('../lib/readfile');
const { SEV } = require('../lib/report');
const { aggregate } = require('../lib/aggregate');
const { scrub, scrubbedName } = require('../lib/scrub');
const { uncover, uncoveredName } = require('../lib/uncover');
const lock = require('../lib/lockfile');

const USAGE = `metapeek — see what a document remembers

  metapeek <file or folder> [more] [options]

  --fail-on <level>  exit 1 if any finding is this severe or worse.
                     one of: high, medium, low, any
  --json             print one JSON array for the whole run, nothing else
  --quiet            print only files that have findings, one line each
  --full             print the whole report for every file, never the table
  --all              open every file in a folder, not only readable formats
  --download         fetch files that iCloud has evicted, instead of skipping
  --clean <depth>    write a cleaned copy beside each file, never over it.
                     identity: names and addresses, nothing that changes
                     what the document does. history: also the dates and
                     the record of how it was written, which costs a live
                     citation link and any registered add-ins.
  --uncover          where a black box is covering text that is still in the
                     file, write a copy with the box taken off, so what it
                     was hiding can be seen and shown to somebody
  --help             this

A folder is walked. One file prints its report; several print a table,
worst first. Exit codes: 0 nothing to report, 1 findings at or above
--fail-on, 2 a file could not be read or the arguments made no sense.`;

const LEVELS = { high: SEV.high, medium: SEV.medium, low: SEV.low, any: SEV.info };

function parseArgs(argv) {
  const opts = { files: [], json: false, quiet: false, help: false, failOn: null, full: false, all: false, download: false, clean: null, uncover: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else if (a === '--full') opts.full = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--download') opts.download = true;
    else if (a === '--uncover') opts.uncover = true;
    else if (a === '--clean') opts.clean = argv[++i];
    else if (a.startsWith('--clean=')) opts.clean = a.slice('--clean='.length);
    else if (a === '--fail-on') opts.failOn = argv[++i];
    else if (a.startsWith('--fail-on=')) opts.failOn = a.slice('--fail-on='.length);
    else if (a.startsWith('-')) return { error: `unknown option: ${a}` };
    else opts.files.push(a);
  }
  if (opts.clean != null && !['identity', 'history'].includes(opts.clean)) {
    return { error: `--clean wants identity or history. Got: ${opts.clean}` };
  }
  if (opts.failOn != null && !(opts.failOn in LEVELS)) {
    return { error: `--fail-on wants one of high, medium, low, any. Got: ${opts.failOn}` };
  }
  return opts;
}

// The three lists are different kinds of evidence, but to a pipeline deciding
// whether to let a file through they are one question: how bad is the worst
// thing in here.
function allFindings(report) {
  return [...report.leaks, ...report.anomalies, ...report.origin];
}

function worstSeverity(report) {
  return allFindings(report).reduce((n, f) => Math.max(n, SEV[f.severity] ?? 0), -1);
}

// Folders that are never documents, and would otherwise take far longer to
// walk than the documents beside them.
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', 'dist', 'out', 'build']);

// On macOS a document is not always a file. Keynote, Pages and Numbers can
// each save as a bundle: a folder the Finder draws as one icon. Walking into
// one turns a single presentation into sixty rows of its own placeholder art,
// which is the opposite of what reading a folder is for.
//
// lib/iwork.js reads the one-file form of all three. The bundle form is a
// directory, so there is no archive to open, and it is skipped as one item
// rather than rummaged through.
const BUNDLE_EXT = new Set([
  'key', 'pages', 'numbers', 'app', 'rtfd', 'band', 'photoslibrary',
  'fcpbundle', 'imovielibrary', 'sparsebundle', 'framework', 'bundle', 'download',
]);

// Word writes a lock file beside an open document: same name behind "~$",
// 162 bytes of owner name. It is not the document, so it is kept out of the
// table, but it is not nothing either, and what it names goes in the summary.
const isLockFile = lock.isLockName;

// Everything worth reading under the paths given, files kept as given and
// folders walked. Sorted so a run over the same folder reads the same way
// twice.
//
// Under "Optimize Mac Storage" a file that has not been opened in a while is
// evicted: the name stays on disk and the contents live only in iCloud, and
// reading one fetches it back. That is right for a file somebody asked for by
// name, and wrong for a folder: pointing this at ~/Desktop found 315 evicted
// files, so a scan that looked like reading turned into a download of most of
// a gigabyte nobody asked for. Walked files that are not here are counted and
// skipped, and --download says to fetch them after all.
function collectFiles(inputs, { all = false, download = false } = {}) {
  const files = [];
  const missing = [];
  const lockFiles = [];
  const evicted = [];

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      missing.push(dir);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (isLockFile(e.name)) {
        // Read for the name inside rather than analysed as a document.
        try {
          const owner = lock.ownerName(fs.readFileSync(path.join(dir, e.name)));
          lockFiles.push({ name: e.name, owner, of: lock.documentSuffix(e.name) });
        } catch { /* a lock file we cannot read says nothing */ }
        continue;
      }
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      const ext = path.extname(e.name).slice(1).toLowerCase();
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !BUNDLE_EXT.has(ext)) walk(full);
      } else if (e.isFile() && (all || READABLE_EXT.has(ext))) {
        let stat = null;
        try { stat = fs.statSync(full); } catch { /* let the read report it */ }
        if (stat && !download && isEvicted(stat)) evicted.push(full);
        else files.push(full);
      }
    }
  };

  for (const input of inputs) {
    let stat;
    try {
      stat = fs.statSync(input);
    } catch {
      // Named directly and not there: that is an error, unlike a file inside
      // a folder that merely did not match the filter.
      missing.push(input);
      continue;
    }
    // A file named on the command line is read whatever it is called. The
    // filter exists to keep a folder walk sane, not to refuse a direct
    // instruction.
    if (stat.isDirectory()) walk(input);
    else files.push(input);
  }
  return { files, missing, lockFiles, evicted };
}

// Writes the cleaned copy beside the original, never over it, and never over
// anything else either. A run that silently replaced last week's cleaned copy,
// or a file that happened to hold the name, would be the one unrecoverable
// thing this program could do.
function writeCleanCopy(file, level) {
  const name = path.basename(file);
  // Cleaning a folder twice used to clean the first run's own output, leaving
  // "… (scrubbed) (scrubbed).docx" behind and growing a copy per run.
  if (/\(scrubbed\)/.test(name)) return { ok: false, reason: 'already a cleaned copy' };

  const target = path.join(path.dirname(file), scrubbedName(name));
  if (fs.existsSync(target)) return { ok: false, reason: `${path.basename(target)} already exists` };

  const result = scrub(fs.readFileSync(file), { level });
  if (!result.ok) return result;
  // Exclusive: fails rather than truncates if the name was taken between the
  // check above and here.
  try {
    fs.writeFileSync(target, result.data, { flag: 'wx' });
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  return { ok: true, target, changes: result.changes };
}

// A copy with the covering boxes removed, beside the original and never over
// it. Only offered for a file where something is actually being covered, so a
// document that was redacted properly is left alone and said to be.
function writeUncovered(file) {
  const target = path.join(path.dirname(file), uncoveredName(path.basename(file)));
  if (fs.existsSync(target)) return { ok: false, reason: `${path.basename(target)} already exists` };
  const result = uncover(fs.readFileSync(file));
  if (!result.ok) return result;
  try {
    fs.writeFileSync(target, result.data, { flag: 'wx' });
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  return { ok: true, target, removed: result.removed };
}

async function readFile(file) {
  let stat = null;
  try { stat = fs.statSync(file); } catch { /* reported by the read below */ }
  // Files on this Mac's Desktop and Documents may be evicted to iCloud, where
  // reading one has to wait for a download. main.js goes through the same
  // reader for the same reason.
  const buf = await readResilient(file);
  return analyze(buf, {
    name: path.basename(file),
    path: path.resolve(file),
    fs: stat ? { birthtime: stat.birthtime, mtime: stat.mtime, size: stat.size } : null,
  });
}

function printReport(report) {
  const bar = '─'.repeat(Math.min(70, process.stdout.columns || 70));
  console.log(`\n${bar}\n${report.file.name}  ·  ${report.format}  ·  ${(report.file.size / 1024).toFixed(0)} KB\n${bar}`);
  report.summary.forEach((s) => console.log(`  ${s}`));

  if (report.effort.minutes != null || report.effort.revisions) {
    console.log('\n EFFORT');
    console.log(`  editing time: ${report.effort.humanTime || 'not recorded'}   saves: ${report.effort.revisions ?? '?'}   sessions: ${report.effort.sessions ?? '?'}`);
    if (report.effort.wordsPerMinute) console.log(`  ${report.effort.wordsPerMinute} words per recorded minute`);
  }
  if (report.timeline && report.timeline.events.length) {
    console.log('\n TIMELINE');
    report.timeline.events.forEach((e) => console.log(`  ${e.date.slice(0, 19).replace('T', ' ')}  ${e.label}${e.note ? ` (${e.note})` : ''}`));
  }
  if (report.leaks.length) {
    console.log('\n EXPOSURE  ' + `[${report.exposure.band}, score ${report.exposure.score}]`);
    report.leaks.forEach((l) => console.log(`  ${l.severity.toUpperCase().padEnd(6)} ${l.title}\n         ${l.detail}`));
  }
  if (report.anomalies.length) {
    console.log('\n ODDITIES');
    report.anomalies.forEach((a) => console.log(`  ${a.severity.toUpperCase().padEnd(6)} ${a.title}\n         ${a.detail}`));
  }
  // How the document came to exist. The window has shown this since it was
  // added; the terminal never has, so the whole of that analysis was
  // invisible from here.
  if (report.origin.length) {
    console.log('\n HOW IT WAS MADE');
    report.origin.forEach((o) => console.log(`  ${o.severity.toUpperCase().padEnd(6)} ${o.title}\n         ${o.detail}`));
  }
  if (report.tools.length) {
    console.log('\n SOFTWARE THAT WORKED ON IT');
    report.tools.forEach((t) => console.log(`  ${t.name.padEnd(28)} ${t.detail || t.kind}`));
  }
  if (report.groups.length) {
    console.log('\n FIELDS');
    for (const g of report.groups) {
      console.log(`  ${g.title}`);
      g.rows.forEach((r) => console.log(`    ${String(r.label).padEnd(28)} ${String(r.value).slice(0, 90)}`));
    }
  }
  if (report.notes.length) { console.log('\n NOTES'); report.notes.forEach((n) => console.log(`  ${n}`)); }
  if (report.errors.length) { console.log('\n ERRORS'); report.errors.forEach((n) => console.log(`  ${n}`)); }
}

// One line per file, for a hook whose output someone reads only when it fails.
function printBrief(report) {
  const worst = allFindings(report)
    .slice()
    .sort((a, b) => SEV[b.severity] - SEV[a.severity])[0];
  console.log(`${report.file.name}: ${worst.severity} ${worst.title}`);
}

const SEVERITY_NAME = ['info', 'low', 'medium', 'high'];

// A folder at a glance, worst first. The point of reading a folder at all is
// to find the two files that need attention among the forty that do not, so
// the order is the answer and the rest is supporting detail.
function printTable(rows, base) {
  const ranked = rows.slice().sort((a, b) => {
    const bySeverity = b.worst - a.worst;
    if (bySeverity) return bySeverity;
    const byCount = b.count - a.count;
    if (byCount) return byCount;
    return a.path.localeCompare(b.path);
  });

  // Only the files with something to say. A folder of eighty photographs has
  // seventy-six that are fine, and listing them buries the four that are not.
  // The count below still accounts for every file read, and --json keeps them
  // all for anything that wants the whole set.
  const interesting = ranked.filter((r) => r.count > 0);
  if (!interesting.length) {
    console.log(`\n  ${ranked.length} file${ranked.length === 1 ? '' : 's'} read, nothing to report in any of them.`);
    return;
  }

  const shown = interesting.map((r) => ({
    worst: r.worst >= 0 ? SEVERITY_NAME[r.worst] : '',
    count: r.count ? String(r.count) : '',
    // Relative to the folder asked about, so the column stays readable and
    // the part that differs between files is the part you can see.
    name: base ? path.relative(base, r.path) || path.basename(r.path) : r.path,
    headline: r.headline || '',
  }));

  const w = (key, min) => Math.max(min, ...shown.map((s) => s[key].length));
  const wWorst = w('worst', 6);
  const wCount = w('count', 5);
  const wName = Math.min(w('name', 4), 52);

  console.log(`\n  ${'WORST'.padEnd(wWorst)}  ${'FOUND'.padStart(wCount)}  ${'FILE'.padEnd(wName)}  WHAT STANDS OUT`);
  for (const s of shown) {
    const name = s.name.length > wName ? `…${s.name.slice(-(wName - 1))}` : s.name.padEnd(wName);
    console.log(`  ${s.worst.padEnd(wWorst)}  ${s.count.padStart(wCount)}  ${name}  ${s.headline}`);
  }

  const quiet = ranked.length - interesting.length;
  console.log(`\n  ${ranked.length} file${ranked.length === 1 ? '' : 's'} read, ${interesting.length} with something to report${quiet ? `, ${quiet} with nothing` : ''}.`);
}

// "a and b", "a, b and c". Joining three things with "and" twice reads as a
// mistake.
function sentenceList(items) {
  if (items.length <= 1) return items[0] || '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

// A count beside a value only earns its place when the counts differ. "19
// Joseph Parker, 6 William Parker" is the finding; "1 x, 1 y, 1 z" is a list
// with noise in it.
function listOf(entries, limit = 6) {
  const varied = entries.some((e) => e.count > 1);
  const shown = entries.slice(0, limit)
    .map((e) => (varied && e.count > 1 ? `${e.value} (${e.count})` : e.value))
    .join(', ');
  const rest = entries.length - Math.min(limit, entries.length);
  return rest > 0 ? `${shown}, and ${rest} more` : shown;
}

// What the set says that no one file in it does.
function printAcross(summary) {
  const lines = [];
  const add = (label, entries) => {
    if (entries.length) lines.push([label, listOf(entries)]);
  };
  add('People', summary.people);
  add('Account names', summary.accounts);
  add('Email addresses', summary.emails);
  add('Organisations', summary.orgs);
  add('Servers', summary.shares);
  add('Software', summary.software);

  if (!lines.length && !summary.lineage.length && !summary.lockFileCount) return;

  console.log('\n  ACROSS THESE FILES');
  const width = Math.max(...lines.map(([l]) => l.length), 14);
  for (const [label, value] of lines) console.log(`  ${label.padEnd(width)}  ${value}`);

  // The findings that only exist for a set of files. Each is explained once
  // and then listed: a folder of two thousand files turns up a dozen of these,
  // and repeating the reasoning under every one buries them.
  const groups = (list, limit = 6) => {
    list.slice(0, limit).forEach((g) => console.log(`    ${sentenceList(g)}`));
    if (list.length > limit) console.log(`    and ${list.length - limit} more`);
  };

  if (summary.related.sameSpelling.length) {
    console.log('\n  The same name written more than one way. Publishing under either attaches');
    console.log('  it to every file carrying the other:');
    groups(summary.related.sameSpelling);
  }
  if (summary.related.sameSurname.length) {
    console.log('\n  These share a surname, which is worth a look rather than a conclusion: one');
    console.log('  person using two given names, or two people:');
    groups(summary.related.sameSurname);
  }
  if (summary.lineage.length) {
    console.log('\n  Word stamps each editing session and the stamps travel with text that is');
    console.log('  copied, so files holding the same ones have content in common:');
    for (const group of summary.lineage.slice(0, 6)) {
      console.log(`    ${group.files.slice(0, 4).join(', ')}${group.files.length > 4 ? `, and ${group.files.length - 4} more` : ''}  (${group.shared} shared)`);
    }
    if (summary.lineage.length > 6) console.log(`    and ${summary.lineage.length - 6} more groups`);
  }
  if (summary.lockFileCount) {
    const who = summary.lockFiles.length ? listOf(summary.lockFiles) : 'nobody it would name';
    console.log(`\n  ${summary.lockFileCount} Office lock file${summary.lockFileCount === 1 ? '' : 's'} here, naming ${who}.`);
    console.log('  These are not documents. Each one is a file whose whole content is the');
    console.log('  name of whoever had the document open, left behind by a crash or a');
    console.log('  force quit, and they get sent on with the folder without being noticed.');
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(opts.error);
    console.error(`\n${USAGE}`);
    return 2;
  }
  if (opts.help || !opts.files.length) {
    (opts.help ? console.log : console.error)(USAGE);
    return opts.help ? 0 : 2;
  }

  const bar = LEVELS[opts.failOn] ?? null;
  const { files, missing, lockFiles, evicted } = collectFiles(opts.files, { all: opts.all, download: opts.download });
  missing.forEach((m) => console.error(`cannot read ${m}`));
  if (evicted.length && !opts.json) {
    console.error(`${evicted.length} file${evicted.length === 1 ? ' is' : 's are'} in iCloud and not on this Mac, so ${evicted.length === 1 ? 'it was' : 'they were'} skipped. --download reads them anyway.`);
  }

  if (!files.length) {
    if (!missing.length) console.error('Nothing readable in what you gave me. --all opens everything.');
    return 2;
  }

  // A folder, or several files, is a list to triage; one file is a thing to
  // read. --full overrules that, and --quiet and --json have their own shapes.
  const asTable = !opts.json && !opts.quiet && !opts.full && files.length > 1;
  // Paths in the table read better against the folder that was asked about.
  const base = opts.files.length === 1 && fs.existsSync(opts.files[0]) && fs.statSync(opts.files[0]).isDirectory()
    ? opts.files[0]
    : null;

  const reports = [];
  const rows = [];
  let unreadable = missing.length;
  let tripped = 0;

  for (const file of files) {
    let report;
    try {
      report = await readFile(file);
    } catch (err) {
      // One bad path must not decide the fate of the rest of the run.
      unreadable++;
      console.error(describeReadError(err, file));
      continue;
    }
    reports.push(report);
    const worst = worstSeverity(report);
    if (bar != null && worst >= bar) tripped++;

    if (opts.json) continue;
    if (asTable) {
      const found = allFindings(report);
      const top = found.slice().sort((a, b) => SEV[b.severity] - SEV[a.severity])[0];
      rows.push({ path: file, worst, count: found.length, headline: top ? top.title : '' });
    } else if (opts.quiet) {
      if (worst >= 0) printBrief(report);
    } else {
      printReport(report);
    }
  }

  if (asTable && rows.length) printTable(rows, base);
  if (asTable) printAcross(aggregate(reports, { lockFiles }));

  if (opts.uncover) {
    let written = 0;
    for (const report of reports) {
      if (!report.file.path || !(report.uncover && report.uncover.available)) continue;
      const out = writeUncovered(report.file.path);
      if (out.ok) {
        written++;
        if (!opts.json) console.log(`  uncovered  ${path.basename(out.target)}  (${out.removed} box${out.removed === 1 ? '' : 'es'} taken off)`);
      } else {
        console.error(`  not uncovered  ${report.file.name}: ${out.reason}`);
      }
    }
    if (!opts.json && !written) console.log('\n  Nothing here is covering text that is still in the file.');
  }

  // Cleaning happens after the reading, so the report above describes the
  // originals. Nothing is written until every file has been read.
  if (opts.clean) {
    let written = 0;
    const refused = [];
    for (const report of reports) {
      const file = report.file.path;
      // A document inside an archive has no path of its own, and rewriting it
      // would mean rebuilding the archive around it.
      if (!file) continue;
      if (!(report.scrub && report.scrub.supported)) {
        refused.push(`${report.file.name}: ${report.scrub && report.scrub.reason ? report.scrub.reason : 'this format cannot be rewritten safely'}`);
        continue;
      }
      const out = writeCleanCopy(file, opts.clean);
      if (out.ok) { written++; if (!opts.json) console.log(`  cleaned  ${path.basename(out.target)}`); }
      else refused.push(`${report.file.name}: ${out.reason}`);
    }
    if (!opts.json) {
      console.log(`\n  ${written} cleaned cop${written === 1 ? 'y' : 'ies'} written beside the originals, which were not touched.`);
      refused.forEach((r) => console.error(`  not cleaned  ${r}`));
    }
  }

  // A single document for the whole run, so a wrapper can parse the output of
  // one invocation. Printing a report per file gave a stream of JSON objects
  // that no parser will accept.
  //
  // The same shape whatever was asked for, including for one file. A consumer
  // that has to test whether it received an array or an object before it can
  // read either is being made to do the work this is supposed to save.
  // "across" rides alongside rather than inside, because it describes the set
  // and the reports describe the files.
  if (opts.json) {
    console.log(JSON.stringify({ files: reports, across: aggregate(reports, { lockFiles }) }, null, 2));
  }

  if (unreadable) return 2;
  return tripped ? 1 : 0;
}

// Only when run as a command. The tests require this file for the pure parts,
// and a module that starts reading files on require cannot be tested.
if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exitCode = 2;
  });
}

module.exports = { parseArgs, worstSeverity, allFindings, LEVELS };
