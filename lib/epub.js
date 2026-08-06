'use strict';
// EPUB. A zip with a manifest: META-INF/container.xml points at a package
// document, and that holds Dublin Core metadata plus whatever the tool that
// built it added.
//
// The interesting part is not the author, which is on the cover anyway. It is
// that a book bought from a shop is often watermarked with the buyer: a name
// or an account id written into the package or the pages, so a copy passed on
// can be traced back to whoever bought it. Calibre and the conversion tools
// leave their own marks too, which say where a file has been.

const X = require('./xml');
const { looksIdentifying, harvestStrings } = require('./report');
const { row } = require('./ooxml');

// X.elements gives attributes but not the text between the tags, and both
// halves matter here: EPUB 2 puts a value in an attribute and EPUB 3 puts it
// between the tags.
function allElements(xml, tag) {
  const local = tag.includes(':') ? tag.split(':').pop() : tag;
  const re = new RegExp(`<(?:[\\w.-]+:)?${local}(\\s[^>]*?)?(/?)>([\\s\\S]*?)</(?:[\\w.-]+:)?${local}>|<(?:[\\w.-]+:)?${local}(\\s[^>]*?)?/>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(xml))) {
    const attrText = m[1] || m[4] || '';
    const attrs = {};
    const are = /(?:([\w.-]+):)?([\w.-]+)\s*=\s*"([^"]*)"/g;
    let a;
    while ((a = are.exec(attrText))) attrs[a[2]] = X.decodeEntities(a[3]);
    out.push({ attrs, inner: X.decodeEntities(X.stripTags(m[3] || '')).trim() });
  }
  return out;
}

function packagePath(zip) {
  const container = zip.readText('META-INF/container.xml');
  const full = container ? X.attrOf(container, 'rootfile', 'full-path') : null;
  if (full && zip.has(full)) return full;
  // A malformed container is common enough that guessing is worth it.
  return zip.names().find((n) => /\.opf$/i.test(n)) || null;
}

// Watermarks a shop writes into a copy so it can be traced back to the buyer.
const WATERMARK = /adept|kobo|barnesandnoble|nook|watermark|booxtream|orderid|order_id|purchase|licensee/i;

function parse(zip, report) {
  report.formatFamily = 'epub';
  report.format = 'EPUB book';

  const opfName = packagePath(zip);
  const opf = opfName ? zip.readText(opfName) : null;
  if (!opf) {
    report.note('This is an EPUB but its package document could not be found, so there is no metadata to read.');
    return report;
  }

  const creators = allElements(opf, 'dc:creator').map((e) => e.inner).filter(Boolean);
  const contributors = allElements(opf, 'dc:contributor').map((e) => e.inner).filter(Boolean);
  const publisher = X.text(opf, 'dc:publisher');
  const title = X.text(opf, 'dc:title');
  const language = X.text(opf, 'dc:language');
  const rights = X.text(opf, 'dc:rights');
  const identifiers = allElements(opf, 'dc:identifier').map((e) => e.inner).filter(Boolean);

  creators.forEach((c) => { if (looksIdentifying(c)) report.person(c, 'Named as the author', opfName); });
  // A contributor is usually the tool, sometimes a person. Only the ones that
  // read like people become people.
  contributors.forEach((c) => {
    if (/calibre|sigil|epub|converter|ebook/i.test(c)) report.tool(c, 'writing', 'Named as a contributor to the book file.', opfName);
    else if (looksIdentifying(c)) report.person(c, 'Named as a contributor', opfName);
  });
  if (publisher) report.org(publisher, opfName);
  report.time('Published', X.text(opf, 'dc:date'), opfName);

  // <meta> carries everything the format did not standardise, which is where
  // both the build tools and the shop watermarks end up.
  const metas = allElements(opf, 'meta').map((e) => ({
    name: e.attrs.name || e.attrs.property || '',
    value: e.attrs.content || e.inner || '',
  })).filter((m) => m.name || m.value);

  const generator = metas.find((m) => /generator|producer|calibre:.*version/i.test(m.name));
  if (generator) report.producer = generator.value;
  const modified = metas.find((m) => /dcterms:modified/i.test(m.name));
  if (modified) report.time('Last modified', modified.value, opfName);

  report.group('Book', [
    row('Title', title),
    row('Author', creators.join(', ') || null),
    row('Contributors', contributors.join(', ') || null),
    row('Publisher', publisher),
    row('Language', language),
    row('Rights', rights),
    row('Built with', report.producer),
  ]);
  if (identifiers.length) {
    report.group('Identifiers', identifiers.map((i) => row('Identifier', i,
      'An ISBN is the book. A UUID is this particular file, and it is the same in every copy made from it.')), { collapsed: identifiers.length > 3 });
  }
  if (metas.length) {
    report.group('Package metadata', metas.slice(0, 40).map((m) => row(m.name || 'meta', m.value)), { collapsed: true });
  }

  const watermarks = metas.filter((m) => WATERMARK.test(m.name) || WATERMARK.test(String(m.value)));
  const found = harvestStrings(opf);
  found.emails.forEach((e) => report.email(e, opfName));

  if (watermarks.length || report.emails.length) {
    report.leak('high', 'This copy carries something that identifies who obtained it',
      `${[...watermarks.map((w) => `${w.name || 'meta'}: ${w.value}`), ...report.emails.map((e) => e.address)].slice(0, 4).join('; ')}. Shops write the buyer into the file so a copy that turns up elsewhere can be traced back. It is in every copy made from this one.`,
      opfName,
      'Nothing can be removed from a book without breaking whatever licence came with it. Treat the file as identifying you.');
  }
  if (contributors.some((c) => /calibre/i.test(c)) || /calibre/i.test(String(report.producer))) {
    report.note('This file has been through Calibre, so it is a converted or re-packaged copy rather than the one the shop delivered.');
  }

  report.scrub = {
    supported: false,
    reason: 'Rewriting a book means rewriting its package document and every reference into it, and a mistake leaves a file no reader will open.',
    actions: ['In Calibre, edit the metadata and save to a new copy'],
  };
  return report;
}

module.exports = { parse, packagePath };
