'use strict';
// OpenDocument (.odt/.ods/.odp) from LibreOffice, OpenOffice and Google Docs exports.
// It keeps a cleaner editing record than Office does: total duration and a
// save count are both first-class fields.
const X = require('./xml');
const { looksIdentifying, harvestStrings, usernameFromPath, decodeTarget } = require('./report');
const { row, num } = require('./ooxml');

const KIND_BY_EXT = {
  odt: 'OpenDocument text', ods: 'OpenDocument spreadsheet', odp: 'OpenDocument presentation',
  odg: 'OpenDocument drawing', odf: 'OpenDocument formula', ott: 'OpenDocument text template',
};

function parse(zip, report) {
  report.formatFamily = 'odf';
  report.format = `${KIND_BY_EXT[report.file.ext] || 'OpenDocument file'} (.${report.file.ext})`;

  const meta = zip.readText('meta.xml') || '';
  const g = (t) => X.text(meta, t);

  const initial = g('meta:initial-creator');
  const last = g('dc:creator');
  report.person(initial, 'Created by', 'meta.xml');
  report.person(last, 'Last saved by', 'meta.xml');
  report.person(g('meta:printed-by'), 'Printed it', 'meta.xml');

  report.time('Created', g('meta:creation-date'), 'meta.xml');
  report.time('Last modified', g('dc:date'), 'meta.xml');
  report.time('Last printed', g('meta:print-date'), 'meta.xml');

  const duration = parseDuration(g('meta:editing-duration'));
  report.effort.minutes = duration != null ? Math.round(duration / 60) : null;
  report.effort.revisions = num(g('meta:editing-cycles'));
  report.effort.sessions = report.effort.revisions;
  report.producer = g('meta:generator');

  const stat = X.elements(meta, 'document-statistic')[0];
  if (stat) {
    report.stats.words = num(stat.attrs['word-count']);
    report.stats.pages = num(stat.attrs['page-count']);
    report.stats.characters = num(stat.attrs['character-count']);
    report.stats.paragraphs = num(stat.attrs['paragraph-count']);
    report.stats.sheets = num(stat.attrs['table-count']);
  }

  report.group('Document properties', [
    row('Title', g('dc:title')),
    row('Subject', g('dc:subject')),
    row('Description', g('dc:description')),
    row('Keywords', g('meta:keyword')),
    row('First author', initial, 'The account that created the document.'),
    row('Last saved by', last),
    row('Written with', report.producer, 'The exact build of the program that saved it, usually including the version and the operating system.'),
    row('Editing time', report.effort.minutes != null ? `${report.effort.minutes} minutes` : null, 'Time the document spent open and being edited, added up across all sessions.'),
    row('Save count', report.effort.revisions, 'How many times the document has been saved.'),
    row('Pages', report.stats.pages),
    row('Words', report.stats.words),
    row('Characters', report.stats.characters),
  ]);

  // User-defined fields, the OpenDocument version of custom properties.
  const userDefined = X.elements(meta, 'user-defined');
  if (userDefined.length) {
    const rows = [];
    const re = /<meta:user-defined\b[^>]*meta:name="([^"]*)"[^>]*>([\s\S]*?)<\/meta:user-defined>/g;
    let m;
    while ((m = re.exec(meta))) {
      const value = X.decodeEntities(m[2]).trim();
      if (value) rows.push(row(X.decodeEntities(m[1]), value));
    }
    if (rows.length) report.group('Custom fields', rows, { collapsed: true });
  }

  trackedChanges(zip, report);
  externalRefs(zip, report);
  scanText(zip, report);

  if (report.producer && /Google/i.test(report.producer)) {
    report.note('This file was exported from Google Docs. Google exports carry very little history, which is why the editing record looks empty.');
  }

  report.scrub = {
    supported: true,
    reason: null,
    actions: [
      'Clear both author names and the printed-by field',
      'Clear the title, subject, keywords and description',
      'Remove the created, modified and last-printed dates',
      'Reset editing duration and save count',
      'Remove user-defined fields',
      'Rename everyone in tracked changes to "Author"',
      'Flatten the timestamps stored on every part inside the file',
    ],
    // Same line as the Office path: the cleaner rewrites what describes the
    // document, never the document. Tracked changes are the words themselves.
    leaves: report.hasTrackedChanges
      ? ['The tracked changes, including the text that was deleted. Everyone in them is renamed to “Author”, but the edits themselves stay.']
      : [],
  };
  return report;
}

function trackedChanges(zip, report) {
  const content = zip.readText('content.xml') || '';
  const infos = X.elements(content, 'change-info');
  if (!infos.length) return;
  report.hasTrackedChanges = true;
  // Each <office:change-info> wraps a dc:creator and dc:date pair.
  const re = /<office:change-info>([\s\S]*?)<\/office:change-info>/g;
  const byAuthor = new Map();
  let m;
  while ((m = re.exec(content))) {
    const who = X.text(m[1], 'dc:creator');
    const when = X.text(m[1], 'dc:date');
    if (!who) continue;
    const rec = byAuthor.get(who) || { count: 0, last: null };
    rec.count++;
    if (when && (!rec.last || when > rec.last)) rec.last = when;
    byAuthor.set(who, rec);
  }
  if (!byAuthor.size) return;
  const rows = [];
  for (const [who, rec] of byAuthor) {
    report.person(who, 'Made tracked edits', 'content.xml');
    if (rec.last) report.time('Last tracked edit', rec.last, 'content.xml', `by ${who}`);
    rows.push(row(who, `${rec.count} change${rec.count === 1 ? '' : 's'}`));
  }
  report.group('Tracked changes still in the file', rows);
  report.leak('high', 'Tracked changes are still stored in this file',
    `Edits from ${byAuthor.size} ${byAuthor.size === 1 ? 'person' : 'people'} are recorded, including the deleted text itself.`,
    'content.xml',
    'Edit > Track Changes > Manage, accept everything, then save.');
}

function externalRefs(zip, report) {
  const content = zip.readText('content.xml') || '';
  const links = [...new Set(X.allAttrs(content, 'a', 'href').concat(X.allAttrs(content, 'image', 'href')))];
  const local = links.filter((l) => /^file:|^\\\\|^[A-Za-z]:\\/.test(l));
  if (local.length) {
    local.forEach((l) => report.path(decodeTarget(l.replace(/^file:\/\/+/, '/')), 'linked file', 'content.xml'));
    report.leak('high', 'The file points at locations on a computer or network',
      `${local.length} link${local.length === 1 ? '' : 's'} store a full path instead of a web address, which names the account or the server they came from.`,
      'content.xml', 'Re-insert linked images as embedded copies.');
  }
  links.filter((l) => /^mailto:/i.test(l)).forEach((l) => report.email(l, 'content.xml'));
}

function scanText(zip, report) {
  let blob = '';
  for (const n of zip.names()) {
    if (!/\.(xml|rdf)$/i.test(n)) continue;
    if (blob.length > 3_000_000) break;
    blob += zip.readText(n) || '';
  }
  const found = harvestStrings(blob);
  for (const p of [...found.unc, ...found.winPaths, ...found.macPaths]) {
    report.path(p, 'found in file contents', 'document parts');
    const u = usernameFromPath(p);
    if (u && looksIdentifying(u)) report.person(u, 'Username inside a stored file path', 'document parts');
  }
  found.emails.forEach((e) => report.email(e, 'document parts'));
}

// ISO 8601 duration: PT1H30M5S, or the older P0D form. Returns seconds.
function parseDuration(s) {
  if (!s) return null;
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(String(s).trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, sec] = m.map((v) => (v == null ? 0 : parseFloat(v)));
  return ((y * 365 + mo * 30 + d) * 86400) + h * 3600 + mi * 60 + sec;
}

module.exports = { parse, parseDuration };
