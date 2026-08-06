'use strict';
// Pages, Numbers and Keynote.
//
// Since 2013 the document itself is protobuf wrapped in Snappy, which nothing
// here decodes. The Metadata folder beside it needs no decoding at all, and it
// holds the two things worth having.
//
// BuildVersionHistory.plist records how the document started and every version
// of the app that has saved it since. On a real file that reads "Template:
// Blank (2017-04-10 15:38)" or "csv", so it says whether a document was begun
// from a template, imported from a spreadsheet, or opened by six different
// versions of Pages over eight years.
//
// Properties.plist holds a set of UUIDs, and they are the interesting part.
// stableDocumentUUID survives Save As, so two files that look unrelated can be
// shown to be the same document; shareUUID is the identifier iCloud
// collaboration hangs off.
//
// The preview image at the top of the package is a rendered picture of the
// first page, which survives redacting the text underneath it.

const plist = require('./plist');
const image = require('./image');
const { row } = require('./ooxml');

const KIND = { pages: 'Pages document', numbers: 'Numbers spreadsheet', key: 'Keynote presentation' };

// A saved iWork file, whether it was written as one file or as a bundle.
function looksLikeIwork(zip) {
  return zip.has('Metadata/DocumentIdentifier')
    || zip.has('Metadata/Properties.plist')
    || zip.names().some((n) => n.startsWith('Index/') && n.endsWith('.iwa'));
}

function readPlist(zip, name) {
  const buf = zip.read(name);
  if (!buf) return null;
  if (plist.isBinaryPlist(buf)) return plist.parse(buf);
  return plist.parseXmlStrings(buf.toString('utf8'));
}

function parse(zip, report) {
  const ext = report.file.ext;
  report.formatFamily = 'iwork';
  report.format = KIND[ext] || 'iWork document';

  const props = readPlist(zip, 'Metadata/Properties.plist') || {};
  const history = readPlist(zip, 'Metadata/BuildVersionHistory.plist') || [];
  const identifier = zip.read('Metadata/DocumentIdentifier');

  // The first entry says where the document came from; the rest are the app
  // builds that have saved it, oldest first.
  const origin = history.find((h) => /^Template:|^csv$|^tsv$|^import/i.test(String(h)));
  const builds = history.filter((h) => h !== origin);

  const template = /^Template:\s*(.+?)\s*\((.+)\)\s*$/.exec(String(origin || ''));
  if (template) {
    report.time('Template made', template[2], 'BuildVersionHistory.plist',
      'the date on the template this document was started from, not on the document');
  }

  report.producer = builds.length ? `${report.format.split(' ')[0]} build ${builds[builds.length - 1]}` : null;

  report.group('Document', [
    row('Started from', template ? `the "${template[1]}" template` : origin || null,
      'iWork records how a document began: a template, or a file imported from another format.'),
    row('App builds that saved it', builds.length ? builds.join(', ') : null,
      'Every version of the app that has written this file, oldest first. A long list means a long life.'),
    row('File format version', props.fileFormatVersion),
    row('Revision', props.revision),
  ]);

  const ids = ['documentUUID', 'stableDocumentUUID', 'shareUUID', 'privateUUID', 'versionUUID']
    .filter((k) => props[k])
    .map((k) => row(k, props[k], k === 'stableDocumentUUID'
      ? 'Survives Save As and Duplicate, so it is the same in every copy made from this document.'
      : k === 'shareUUID' ? 'The identifier iCloud collaboration uses for this document.' : undefined));
  if (ids.length) report.group('Identifiers', ids, { collapsed: true });

  if (identifier || props.stableDocumentUUID) {
    report.leak('medium', 'This document carries an identifier that follows every copy of it',
      `${props.stableDocumentUUID || identifier.toString('latin1')}. iWork gives each document an id and keeps it through Save As and Duplicate, so two files with different names, dates and contents can still be shown to be the same document.`,
      'Metadata/Properties.plist',
      'Copy the contents into a new document rather than duplicating the file.');
  }

  // A rendered picture of the first page, sitting at the top of the package.
  const previews = zip.names().filter((n) => /^preview.*\.(jpe?g|png)$/i.test(n));
  if (previews.length) {
    const data = zip.read(previews[0]);
    const meta = data ? image.extract(data) : null;
    report.note(`This file carries ${previews.length === 1 ? 'a rendered preview' : `${previews.length} rendered previews`} of its first page. A picture of the page survives anything done to the text underneath it, so a preview made before an edit still shows what was there.`);
    if (meta && meta.exif && meta.exif.GPSPosition) {
      report.leak('high', 'The preview image records where it was made',
        `The preview inside this document carries the coordinates ${meta.exif.GPSPosition.lat}, ${meta.exif.GPSPosition.lon}.`,
        previews[0], 'Nothing here can rewrite an iWork file. Export to PDF and clean that.');
    }
  }

  if (builds.length > 1) {
    report.note(`This document has been saved by ${builds.length} different versions of the app, which is a record of how long it has been in use.`);
  }

  report.scrub = {
    supported: false,
    reason: 'The document itself is a compressed protobuf stream that MetaPeek does not decode, so a rebuilt file could not be trusted to open.',
    actions: [
      'In Pages, Numbers or Keynote: File > Export To, which writes a fresh file without the identifiers',
      'Or copy the contents into a new document',
    ],
  };
  return report;
}

module.exports = { parse, looksLikeIwork };
