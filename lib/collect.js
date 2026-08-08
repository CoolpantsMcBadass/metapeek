'use strict';
// Everything worth reading under a set of paths.
//
// This was written inside the command line tool and lived there alone, which
// meant the window could only ever be pointed at one file. Reading a folder
// is where lib/aggregate.js becomes answerable, so the walk belongs somewhere
// both surfaces can reach it.
//
// It only decides what to read. Nothing here opens a document or analyses
// one: it returns paths, plus the three things a walk finds that are not
// documents and would otherwise vanish silently.

const fs = require('fs');
const path = require('path');
const { READABLE_EXT } = require('./analyze');
const { isEvicted } = require('./readfile');
const lock = require('./lockfile');
// What counts as a document, and what the walk refuses to enter. Shared with
// the web build, which walks with a directory input instead of a filesystem.
const pick = require('./pick');

// Word writes a lock file beside an open document: same name behind "~$",
// 162 bytes of owner name. It is not the document, so it is kept out of the
// results, but it is not nothing either, and what it names goes in the
// summary.
const isLockFile = lock.isLockName;

// Files kept as given and folders walked. Sorted so a run over the same
// folder reads the same way twice.
//
// Under "Optimize Mac Storage" a file that has not been opened in a while is
// evicted: the name stays on disk and the contents live only in iCloud, and
// reading one fetches it back. That is right for a file somebody asked for by
// name, and wrong for a folder: pointing this at ~/Desktop found 315 evicted
// files, so a scan that looked like reading turned into a download of most of
// a gigabyte nobody asked for. Walked files that are not here are counted and
// skipped, and `download` says to fetch them after all.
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
      if (e.isDirectory()) {
        if (!pick.skipDir(e.name)) walk(full);
      } else if (e.isFile() && pick.wantFile(e.name, READABLE_EXT, { all })) {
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
    // A file named directly is read whatever it is called. The filter exists
    // to keep a folder walk sane, not to refuse a direct instruction.
    if (stat.isDirectory()) walk(input);
    else files.push(input);
  }
  return { files, missing, lockFiles, evicted };
}

module.exports = { collectFiles, SKIP_DIRS: pick.SKIP_DIRS, BUNDLE_EXT: pick.BUNDLE_EXT };
