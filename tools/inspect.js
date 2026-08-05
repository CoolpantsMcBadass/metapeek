#!/usr/bin/env node
'use strict';
// Terminal harness for the parsers, so the engine can be tested without Electron.
//   node tools/inspect.js file.docx [--json]
const fs = require('fs');
const path = require('path');
const { analyze } = require('../lib/analyze');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const files = args.filter((a) => !a.startsWith('--'));

if (!files.length) {
  console.error('usage: node tools/inspect.js <file> [more files] [--json]');
  process.exit(1);
}

for (const f of files) {
  const buf = fs.readFileSync(f);
  let stat = null;
  try { stat = fs.statSync(f); } catch { /* ignore */ }
  const report = analyze(buf, {
    name: path.basename(f),
    path: path.resolve(f),
    fs: stat ? { birthtime: stat.birthtime, mtime: stat.mtime, size: stat.size } : null,
  });

  if (asJson) { console.log(JSON.stringify(report, null, 2)); continue; }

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
