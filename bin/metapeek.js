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
const { analyze } = require('../lib/analyze');
const { readResilient, describeReadError } = require('../lib/readfile');
const { SEV } = require('../lib/report');

const USAGE = `metapeek — see what a document remembers

  metapeek <file> [more files] [options]

  --fail-on <level>  exit 1 if any finding is this severe or worse.
                     one of: high, medium, low, any
  --json             print one JSON array for the whole run, nothing else
  --quiet            print only files that have findings, one line each
  --help             this

Exit codes: 0 nothing to report, 1 findings at or above --fail-on,
2 a file could not be read or the arguments made no sense.`;

const LEVELS = { high: SEV.high, medium: SEV.medium, low: SEV.low, any: SEV.info };

function parseArgs(argv) {
  const opts = { files: [], json: false, quiet: false, help: false, failOn: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else if (a === '--fail-on') opts.failOn = argv[++i];
    else if (a.startsWith('--fail-on=')) opts.failOn = a.slice('--fail-on='.length);
    else if (a.startsWith('-')) return { error: `unknown option: ${a}` };
    else opts.files.push(a);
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

async function readFile(file) {
  let stat = null;
  try { stat = fs.statSync(file); } catch { /* reported by the read below */ }
  if (stat && stat.isDirectory()) {
    const err = new Error(`${file} is a folder`);
    err.code = 'EISDIR';
    throw err;
  }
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
  const reports = [];
  let unreadable = 0;
  let tripped = 0;

  for (const file of opts.files) {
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
    if (opts.quiet) {
      if (worst >= 0) printBrief(report);
    } else {
      printReport(report);
    }
  }

  // A single document for the whole run, so a wrapper can parse the output of
  // one invocation. Printing a report per file gave a stream of JSON objects
  // that no parser will accept.
  if (opts.json) console.log(JSON.stringify(reports, null, 2));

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
