'use strict';
// What counts as a document worth reading, and what does not.
//
// Two different things do the walking. In the app it is lib/collect.js with
// the filesystem in front of it; in the browser it is a directory input,
// which hands the page a flat list of files that have already been walked.
// Neither one gets to decide these rules on its own: a folder read on the
// page and the same folder read in the app have to come back with the same
// documents in them, or the two builds are quietly different tools.
//
// So the rules live here, with no filesystem and no DOM, and both callers
// ask this module.

const path = require('path');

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

const extOf = (name) => path.extname(name).slice(1).toLowerCase();

// A directory the walk should not descend into.
function skipDir(name) {
  return SKIP_DIRS.has(name) || BUNDLE_EXT.has(extOf(name));
}

// A file worth opening, by name alone. `readable` is the set of extensions
// the parsers handle, passed in rather than imported so this module stays
// free of everything else.
function wantFile(name, readable, { all = false } = {}) {
  if (name.startsWith('.')) return false;
  return all || readable.has(extOf(name));
}

// The browser's directory input gives every file a relative path with the
// folders already flattened into it, so the decision the app makes while
// descending has to be made here in one go instead. Any segment that the app
// would have refused to enter refuses the whole file.
function skipRelative(relativePath) {
  const parts = String(relativePath || '').split('/');
  // The last segment is the file; every one before it is a folder.
  return parts.slice(0, -1).some((seg) => seg && (seg.startsWith('.') || skipDir(seg)));
}

module.exports = { SKIP_DIRS, BUNDLE_EXT, extOf, skipDir, wantFile, skipRelative };
