'use strict';
// The four path functions the browser build needs. lib/ only ever calls
// extname; the rest are here for the bridge, which builds virtual paths for
// files that have no location on disk.

function basename(p, ext) {
  const s = String(p || '');
  const cut = s.lastIndexOf('/');
  const base = cut === -1 ? s : s.slice(cut + 1);
  if (ext && base.endsWith(ext) && base !== ext) return base.slice(0, -ext.length);
  return base;
}

function extname(p) {
  const base = basename(p);
  // A leading dot is a hidden file, not an extension: ".gitignore" has none.
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot);
}

function dirname(p) {
  const s = String(p || '');
  const cut = s.lastIndexOf('/');
  if (cut === -1) return '.';
  if (cut === 0) return '/';
  return s.slice(0, cut);
}

function join(...parts) {
  const joined = parts.filter((p) => p !== '' && p != null).join('/');
  const absolute = joined.startsWith('/');
  const out = [];
  for (const seg of joined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return (absolute ? '/' : '') + out.join('/') || '.';
}

module.exports = { basename, extname, dirname, join, sep: '/' };
