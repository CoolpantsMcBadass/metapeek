'use strict';
// SVG. A drawing is XML, and the editors that write it leave a good deal of
// themselves in it.
//
// The one worth knowing about is Inkscape's. When a drawing links a bitmap,
// or exports one, Inkscape records the absolute path it used: sodipodi:absref
// on the image, sodipodi:docbase on the document, inkscape:export-filename on
// anything exported. Those are full paths, so they carry the account name and
// the directory structure of the machine that drew the file, and they are
// regenerated every time it is saved, so deleting them by hand does not stick.
// An icon committed to a public repository takes them along.
//
// Illustrator signs its work in a comment and an XMP packet instead, and both
// Inkscape and Illustrator will write a dc:creator if the document properties
// were ever filled in.

const X = require('./xml');
const { looksIdentifying, harvestStrings, usernameFromPath } = require('./report');
const { row } = require('./ooxml');

// Attributes that hold a path to somewhere on the machine that drew this.
const PATH_ATTRS = ['sodipodi:absref', 'sodipodi:docbase', 'inkscape:export-filename'];

function looksLikeSvg(text) {
  return /<svg[\s>]/i.test(text.slice(0, 4096));
}

function parse(buf, report) {
  report.formatFamily = 'svg';
  report.format = 'SVG drawing';
  const xml = buf.toString('utf8');

  const inkscape = /inkscape:version="([^"]*)"/.exec(xml);
  const illustrator = /Generator:\s*Adobe Illustrator[^-\n]*/i.exec(xml);
  const sketch = /<!--\s*Generator:\s*Sketch/i.exec(xml);
  report.producer = inkscape ? `Inkscape ${inkscape[1]}`
    : illustrator ? illustrator[0].replace(/\s+/g, ' ').trim()
    : sketch ? 'Sketch' : null;

  // The Dublin Core block Inkscape writes from File > Document Properties >
  // Metadata, and Illustrator writes from its own.
  const creator = X.text(xml, 'dc:creator') ? X.stripTags(X.text(xml, 'dc:creator')).trim() : null;
  const title = X.text(xml, 'dc:title');
  const rights = X.text(xml, 'dc:rights') ? X.stripTags(X.text(xml, 'dc:rights')).trim() : null;
  if (creator && looksIdentifying(creator)) report.person(creator, 'Named as the author', 'dc:creator');
  if (rights && looksIdentifying(rights)) report.org(rights, 'dc:rights');
  report.time('Created', X.text(xml, 'dc:date'), 'dc:date');

  const paths = [];
  for (const attr of PATH_ATTRS) {
    const re = new RegExp(`${attr.replace(':', '\\:')}="([^"]*)"`, 'g');
    let m;
    while ((m = re.exec(xml))) {
      const value = X.decodeEntities(m[1]).replace(/^file:\/+/i, '');
      if (value && !paths.includes(value)) paths.push(value);
    }
  }
  paths.forEach((p) => report.path(p, 'recorded by the editor', 'SVG attributes'));

  const users = [...new Set(paths.map(usernameFromPath).filter((u) => u && looksIdentifying(u)))];
  users.forEach((u) => report.person(u, 'Username inside a stored file path', 'SVG attributes'));

  const found = harvestStrings(xml);
  found.emails.forEach((e) => report.email(e, 'SVG contents'));

  const embedded = (xml.match(/xlink:href="data:image\//g) || []).length;

  report.group('Drawing', [
    row('Written with', report.producer, 'The editor that last saved this drawing, as the file itself reports it.'),
    row('Title', title),
    row('Author', creator),
    row('Licence', X.attrOf(xml, 'cc:license', 'rdf:resource')),
    row('Rights', rights),
    row('Editor paths', paths.length || null, 'Absolute paths the editor recorded for linked or exported bitmaps.'),
    row('Embedded images', embedded || null, 'Bitmaps stored inside the drawing rather than linked.'),
  ]);

  if (paths.length) {
    const detail = users.length
      ? `${paths.slice(0, 3).join(', ')}${paths.length > 3 ? `, and ${paths.length - 3} more` : ''}. ${users.length === 1 ? 'That names the account' : 'Those name the accounts'} ${users.join(', ')}.`
      : `${paths.slice(0, 3).join(', ')}${paths.length > 3 ? `, and ${paths.length - 3} more` : ''}.`;
    report.leak(users.length ? 'high' : 'medium',
      `${paths.length === 1 ? 'A full path to this machine is' : `${paths.length} full paths to this machine are`} stored in the drawing`,
      `${detail} Inkscape records where a linked or exported bitmap lives and rewrites the attribute on every save, so removing it by hand does not keep it out.`,
      'SVG attributes',
      'In Inkscape, save as Plain SVG or Optimised SVG rather than Inkscape SVG. The cleaned copy below removes them.');
  }

  if (embedded) {
    report.note(`${embedded} bitmap${embedded === 1 ? ' is' : 's are'} embedded in this drawing as data. Anything those images remember, including camera details and location, is inside this file too.`);
  }

  report.scrub = {
    supported: true,
    reason: null,
    actions: [
      'Remove the absolute paths the editor recorded for linked and exported bitmaps',
      'Clear the author, title and rights fields',
      'Remove the editor version and the XMP block',
    ],
    leaves: embedded
      ? ['The bitmaps embedded in the drawing. They are the picture, so removing them would empty it.']
      : [],
  };
  return report;
}

module.exports = { parse, looksLikeSvg, PATH_ATTRS };
