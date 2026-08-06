'use strict';
// Produces a cleaned copy of a file. It never touches the original, and it
// only rewrites formats it can rebuild safely: the zip-based Office and
// OpenDocument families, plus JPEG and PNG.
const zip = require('./zip');
const image = require('./image');
const svg = require('./svg');
const X = require('./xml');

const ANON = 'Author';
const EPOCH = new Date(Date.UTC(1980, 0, 1));

// Decompress every part of the archive before changing any of it, and report
// the ones that would not come out.
//
// A part that cannot be read cannot be written back, and the rebuilt file
// would simply not contain it. That is the worst way for this to fail: Word
// opens the result to an error, or to missing content, and by then the
// cleaned copy has usually been sent on without anybody opening it. Refusing
// the whole job is the honest answer. Entries fail here when the archive is
// damaged, truncated, or packed with a compression method beyond the two
// (stored and deflate) that lib/zip understands.
function readParts(z) {
  const parts = [];
  const unreadable = [];
  for (const entry of z.entries) {
    const data = z.readEntry(entry);
    if (data == null) unreadable.push(entry.name);
    else parts.push({ entry, name: entry.name, data });
  }
  return { parts, unreadable };
}

function unreadableReason(names) {
  const shown = names.slice(0, 3).join(', ');
  const more = names.length > 3 ? `, and ${names.length - 3} more` : '';
  return `${names.length} part${names.length === 1 ? '' : 's'} of this file could not be unpacked (${shown}${more}), so a cleaned copy would be missing ${names.length === 1 ? 'it' : 'them'}. MetaPeek will not write a file it cannot rebuild in full. The archive may be damaged, or packed with a compression method it does not read.`;
}

// Entry point: takes the original bytes and returns either a rebuilt copy
// with the metadata removed, or a reason why it will not try. The format is
// decided by what is in the bytes rather than by the file name, because a
// renamed file is exactly the case where the extension lies.
//
// Two depths, and the line between them is what removal costs rather than how
// much of it there is.
//
// "identity" takes out who: the names, the addresses, the account behind the
// comments, the company, the camera. Nothing it removes changes what the
// document says, how it behaves, or what it can still do. A citation stays
// live, an add-in stays registered, the editing history stays intact.
//
// "history" takes out who, when and how, and some of that has a price. The
// citation field codes are emptied, so a live Zotero link stops resolving and
// only the cached text remains. The add-in registrations go. The dates and
// the editing-session ids go, which is the point, and is also the difference
// between a document that says nothing about its own past and one that has
// obviously been through something.
//
// The default is "history", because that is what this did before there was a
// choice, and a caller that has not been told about the choice should get the
// thorough answer rather than the quiet one.
const LEVELS = new Set(['identity', 'history']);

function scrub(buf, { level = 'history' } = {}) {
  if (!LEVELS.has(level)) return { ok: false, reason: `Cleaning level must be identity or history. Got: ${level}` };
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (isZip) {
    const z = zip.open(buf);
    if (!z) return { ok: false, reason: 'The archive could not be read.' };
    if (z.has('docProps/core.xml')) return scrubOoxml(z, level);
    if (z.has('meta.xml')) return scrubOdf(z, level);
    return { ok: false, reason: 'This zip file has no metadata part to clean.' };
  }
  if (svg.looksLikeSvg(buf.subarray(0, 4096).toString('utf8'))) return scrubSvg(buf, level);
  const kind = image.sniff(buf);
  if (kind === 'jpeg') {
    return { ok: true, data: image.stripJpeg(buf), changes: ['Removed the EXIF, XMP and comment blocks, keeping the colour profile'] };
  }
  if (kind === 'png') {
    return { ok: true, data: image.stripPng(buf), changes: ['Removed the text, EXIF and timestamp chunks, keeping the colour profile'] };
  }
  return { ok: false, reason: 'MetaPeek cannot rewrite this format safely.' };
}

// An SVG is text, so this rewrites it as text. The drawing itself is elements
// and path data and is not touched; what goes is the bookkeeping around it.
//
// The paths matter most. Inkscape writes the absolute location of every linked
// or exported bitmap and rewrites it on every save, so a drawing that has ever
// been saved on this machine carries the account name until something takes it
// out on the way past.
function scrubSvg(buf, level) {
  const deep = level === 'history';
  const changes = [];
  let xml = buf.toString('utf8');

  const before = xml;
  for (const attr of svg.PATH_ATTRS) {
    xml = xml.replace(new RegExp(`\\s${attr.replace(':', '\\:')}="[^"]*"`, 'g'), '');
  }
  if (xml !== before) changes.push('Removed the absolute paths the editor recorded for linked and exported bitmaps');

  // dc:creator wraps the name in cc:Agent > dc:title, so the whole block goes
  // rather than the innermost element, which would leave an empty shell.
  const hadCreator = /<dc:creator[\s>]/.test(xml);
  xml = xml.replace(/<dc:creator\b[\s\S]*?<\/dc:creator>/g, '')
    .replace(/<dc:creator\b[^>]*\/>/g, '')
    .replace(/<dc:rights\b[\s\S]*?<\/dc:rights>/g, '')
    .replace(/<dc:contributor\b[\s\S]*?<\/dc:contributor>/g, '');
  if (hadCreator) changes.push('Cleared the author and rights fields');

  if (deep) {
    const hadTitle = /<dc:(title|description|date)[\s>]/.test(xml);
    for (const tag of ['dc:title', 'dc:description', 'dc:date', 'dc:subject']) {
      xml = xml.replace(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}>`, 'g'), '')
        .replace(new RegExp(`<${tag}\\b[^>]*/>`, 'g'), '');
    }
    if (hadTitle) changes.push('Cleared the title, description and date');

    const hadVersion = /inkscape:version="/.test(xml) || /Generator:\s*Adobe/i.test(xml);
    xml = xml.replace(/\sinkscape:version="[^"]*"/g, '')
      .replace(/<!--\s*Generator:[\s\S]*?-->/g, '');
    if (hadVersion) changes.push('Removed the editor version');

    const hadXmp = /<x:xmpmeta/i.test(xml);
    xml = xml.replace(/<x:xmpmeta[\s\S]*?<\/x:xmpmeta>/gi, '');
    if (hadXmp) changes.push('Removed the XMP block');
  }

  if (!changes.length) return { ok: false, reason: 'There is nothing in this drawing to remove.' };
  return { ok: true, data: Buffer.from(xml, 'utf8'), changes };
}

// Replace the text of an element, keeping its attributes.
function setText(xml, tag, value) {
  const local = tag.split(':').pop();
  const re = new RegExp(`(<(?:[\\w.-]+:)?${local}(?:\\s[^>]*)?>)([\\s\\S]*?)(</(?:[\\w.-]+:)?${local}>)`, 'i');
  if (!re.test(xml)) return xml;
  return xml.replace(re, (m, open, _old, close) => `${open}${X.escapeXml(value)}${close}`);
}

function setAllAttrs(xml, attr, value) {
  const local = attr.split(':').pop();
  const re = new RegExp(`((?:[\\w.-]+:)?${local})\\s*=\\s*"[^"]*"`, 'g');
  return xml.replace(re, `$1="${X.escapeXml(value)}"`);
}

// Revision Save IDs, on every element that can carry one. They are optional
// attributes, so a document with none is still valid and Word simply starts a
// fresh table the next time it saves. Removing them is what stops a cleaned
// copy from still reporting how many sittings went into it.
const RSID_ATTRS = /\s(?:w:)?rsid(?:R|RDefault|RPr|P|Tr|Del|Sect|Root)?="[0-9A-Fa-f]*"/g;

// Field codes that carry a citation manager's own bookkeeping: library IDs,
// account IDs and a copy of every reference's metadata. Word treats an ADDIN
// field as opaque and keeps showing the result it already cached, so emptying
// the instruction leaves the page identical and only breaks the live link
// back to the reference manager.
const CITATION_INSTR = /(<w:instrText(?:\s[^>]*)?>)([\s\S]*?)(<\/w:instrText>)/g;
const CITATION_CODE = /ZOTERO|CSL_CITATION|MENDELEY|EN\.CITE|EN\.REFLIST|REFWORKS|PAPERS2?_CITATION/i;

// Parts that exist only to name an Office add-in.
const ADDIN_PART = /^word\/(webextensions\/|taskpanes\.xml$)/i;

function stripRsids(xml) {
  return xml.replace(RSID_ATTRS, '').replace(/<w:rsids>[\s\S]*?<\/w:rsids>/g, '');
}

// Word's own "remove personal information on save" switch. Setting it on a
// cleaned copy is true — the information has been removed — and it stops the
// file from looking script-generated: an empty session table with no
// explanation is one of the signs of a document Word never wrote.
//
// The element has a fixed position in the settings sequence, after the three
// that can precede it, so it is inserted there rather than at the front.
const SETTINGS_BEFORE = ['writeProtection', 'view', 'zoom'];

function markPrivacyStripped(xml) {
  if (/<w:removePersonalInformation\b/.test(xml)) return xml;
  const open = /<w:settings\b[^>]*>/.exec(xml);
  if (!open) return xml;

  let at = open.index + open[0].length;
  const tag = /<w:([\w]+)\b[^>]*?(\/?)>/g;
  tag.lastIndex = at;
  let m;
  while ((m = tag.exec(xml))) {
    if (!SETTINGS_BEFORE.includes(m[1])) break;
    at = m.index + m[0].length;
  }
  return `${xml.slice(0, at)}<w:removePersonalInformation/><w:removeDateAndTime/>${xml.slice(at)}`;
}

function stripCitationPayloads(xml) {
  return xml.replace(CITATION_INSTR, (m, open, body, close) =>
    (CITATION_CODE.test(body) ? `${open} ADDIN ${close}` : m));
}

// Dropping a part means dropping everything that points at it, or Word
// refuses to open the file.
function dropReferences(xml, names) {
  let out = xml;
  for (const name of names) {
    const target = name.replace(/^word\//, '');
    out = out
      .replace(new RegExp(`<Relationship\\b[^>]*Target="[^"]*${escapeRe(target)}"[^>]*/>`, 'g'), '')
      .replace(new RegExp(`<Override\\b[^>]*PartName="/${escapeRe(name)}"[^>]*/>`, 'g'), '');
  }
  return out.replace(/<Relationship\b[^>]*webextension[^>]*\/>/gi, '');
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Rebuild an Office package with the identifying parts emptied or removed.
// Walks every part in the original order, rewrites the ones that carry
// metadata, and hands the whole set to the zip writer with flattened dates.
function scrubOoxml(z, level = 'history') {
  const { parts, unreadable } = readParts(z);
  if (unreadable.length) return { ok: false, reason: unreadableReason(unreadable) };

  const deep = level === 'history';
  const changes = [];
  const files = [];

  // Dropping an add-in part unregisters the add-in, which is a change to what
  // the document can do rather than to what it says about anybody.
  const dropped = deep ? z.entries.map((e) => e.name).filter((n) => ADDIN_PART.test(n)) : [];
  if (dropped.length) changes.push('Removed the Office add-ins recorded against the document');

  for (const part of parts) {
    const name = part.name;
    let data = part.data;
    // Add-in parts and their own relationship files go entirely.
    if (deep && (ADDIN_PART.test(name) || /^word\/webextensions\/_rels\//i.test(name))) continue;
    if (deep && /^word\/_rels\/taskpanes\.xml\.rels$/i.test(name)) continue;

    if (name === 'docProps/core.xml') {
      let xml = data.toString('utf8');
      if (X.text(xml, 'dc:creator')) changes.push('Cleared the author name');
      if (X.text(xml, 'cp:lastModifiedBy')) changes.push('Cleared the last-saved-by name');
      // The title and the keywords describe the work, not the worker. Somebody
      // set them on purpose, and a copy cleaned of who wrote it has no reason
      // to forget what it is about.
      if (deep && (X.text(xml, 'dc:title') || X.text(xml, 'dc:subject') || X.text(xml, 'cp:keywords') || X.text(xml, 'dc:description'))) {
        changes.push('Cleared the title, subject, keywords and comments fields');
      }
      const coreTags = deep
        ? ['dc:creator', 'cp:lastModifiedBy', 'dc:title', 'dc:subject', 'cp:keywords', 'dc:description', 'cp:category', 'cp:contentStatus']
        : ['dc:creator', 'cp:lastModifiedBy'];
      for (const tag of coreTags) xml = setText(xml, tag, '');
      if (deep) xml = setText(xml, 'cp:revision', '1');
      // The dates go too. They date the work rather than name anybody, but
      // together they say when it started, how long it ran and when it
      // stopped, which is exactly the sort of thing a cleaned copy should
      // not still be saying.
      const hadDates = deep && /<dcterms:(created|modified)\b/.test(xml);
      if (deep) {
        xml = xml.replace(/<dcterms:(\w+)\b[^>]*>[\s\S]*?<\/dcterms:\1>/g, '')
          .replace(/<dcterms:\w+\b[^>]*\/>/g, '')
          .replace(/<cp:lastPrinted\b[^>]*>[\s\S]*?<\/cp:lastPrinted>/g, '')
          .replace(/<cp:lastPrinted\b[^>]*\/>/g, '');
      }
      if (hadDates) changes.push('Removed the created, modified and last-printed dates');
      data = Buffer.from(xml, 'utf8');
    } else if (name === 'docProps/app.xml') {
      let xml = data.toString('utf8');
      if (X.text(xml, 'Company')) changes.push('Cleared the company name');
      if (X.text(xml, 'Manager')) changes.push('Cleared the manager name');
      const tpl = X.text(xml, 'Template');
      // A template path often carries an account name, so it goes either way.
      if (tpl && !/^Normal(\.dot[mx]?)?$/i.test(tpl)) changes.push('Reset the template path');
      if (deep && X.text(xml, 'TotalTime')) changes.push('Reset the editing time to zero');
      xml = setText(xml, 'Company', '');
      xml = setText(xml, 'Manager', '');
      xml = setText(xml, 'Template', 'Normal.dotm');
      if (deep) xml = setText(xml, 'TotalTime', '0');
      // The outline of every heading, sheet name or slide title lives here
      // and survives deleting the content itself. Word rebuilds it on save.
      const before = xml;
      if (deep) {
        xml = xml.replace(/<HeadingPairs>[\s\S]*?<\/HeadingPairs>/g, '')
          .replace(/<TitlesOfParts>[\s\S]*?<\/TitlesOfParts>/g, '');
      }
      if (xml !== before) changes.push('Removed the list of headings, sheet names and slide titles');
      data = Buffer.from(xml, 'utf8');
    } else if (name === 'docProps/custom.xml') {
      // Emptied rather than deleted, so the package relationships stay valid.
      changes.push('Removed the custom properties');
      data = Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"/>', 'utf8');
    } else if (name === 'word/people.xml') {
      // This one has to be tested before the general Office XML branch below,
      // which would otherwise match it first and leave the addresses in place.
      changes.push('Removed the account addresses behind the comments');
      data = Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"/>', 'utf8');
    } else if (name === '[Content_Types].xml' || /_rels\/\.rels$|^word\/_rels\/document\.xml\.rels$/.test(name)) {
      const xml = data.toString('utf8');
      const out = dropped.length ? dropReferences(xml, dropped) : xml;
      if (out !== xml) data = Buffer.from(out, 'utf8');
    } else if (/^(word|ppt|xl)\/.*\.xml$/.test(name)) {
      const xml = data.toString('utf8');
      let out = xml;
      if (/\bw:author\s*=|\bw15:author\s*=|\bw:initials\s*=/.test(out)) {
        out = setAllAttrs(out, 'w:author', ANON);
        out = setAllAttrs(out, 'w15:author', ANON);
        out = setAllAttrs(out, 'w:initials', 'A');
        changes.push('Renamed everyone in tracked changes and comments to "Author"');
      }
      if (deep) {
        const beforeRsid = out;
        out = stripRsids(out);
        if (out !== beforeRsid) changes.push('Removed the editing-session IDs, which recorded how the text was built up');

        // Emptying these breaks the live link back to Zotero or Mendeley.
        // Word keeps showing the cached citation, so the page is unchanged,
        // but the reference no longer updates.
        const beforeCite = out;
        out = stripCitationPayloads(out);
        if (out !== beforeCite) changes.push('Emptied the citation-manager field codes, which carried account and library IDs');

        // Only truthful once the history really has gone. Setting it on a copy
        // that still has its dates and session ids would be a lie in the file.
        if (name === 'word/settings.xml') {
          const beforeFlag = out;
          out = markPrivacyStripped(out);
          if (out !== beforeFlag) changes.push('Turned on Word’s own "remove personal information on save" setting');
        }
      }

      if (out !== xml) data = Buffer.from(out, 'utf8');
    } else if (/^customXml\/item\d*\.xml$/i.test(name)) {
      changes.push('Removed the embedded system data');
      data = Buffer.from('<root/>', 'utf8');
    } else if (/\/media\/[^/]+\.(jpe?g|png)$/i.test(name)) {
      const kind = image.sniff(data);
      const stripped = kind === 'jpeg' ? image.stripJpeg(data) : kind === 'png' ? image.stripPng(data) : null;
      if (stripped && stripped.length < data.length) {
        changes.push('Stripped the camera and location data from the embedded photos');
        data = stripped;
      }
    }
    files.push({ name, data });
  }

  changes.push('Flattened the timestamps on every part inside the file');
  return { ok: true, data: zip.write(files, EPOCH), changes: [...new Set(changes)] };
}

// The OpenDocument equivalent: nearly all of the metadata lives in one part
// (meta.xml), with tracked-change authors in the content and styles.
function scrubOdf(z, level = 'history') {
  const { parts, unreadable } = readParts(z);
  if (unreadable.length) return { ok: false, reason: unreadableReason(unreadable) };

  const deep = level === 'history';
  const changes = [];
  const files = [];

  for (const part of parts) {
    const name = part.name;
    let data = part.data;

    if (name === 'meta.xml') {
      let xml = data.toString('utf8');
      if (X.text(xml, 'meta:initial-creator') || X.text(xml, 'dc:creator')) changes.push('Cleared both author names');
      xml = setText(xml, 'meta:initial-creator', '');
      xml = setText(xml, 'dc:creator', '');
      xml = setText(xml, 'meta:printed-by', '');
      if (deep) {
        xml = setText(xml, 'meta:editing-duration', 'PT0S');
        xml = setText(xml, 'meta:editing-cycles', '1');
      }

      // The same descriptive fields the Office path clears. A cleaned .odt
      // used to keep its title, subject and keywords while a cleaned .docx
      // lost them, which is a difference nobody could have guessed at from
      // the button.
      const described = deep && ['dc:title', 'dc:subject', 'dc:description'].some((tag) => X.text(xml, tag));
      if (deep) for (const tag of ['dc:title', 'dc:subject', 'dc:description']) xml = setText(xml, tag, '');
      // Keywords are one element per keyword rather than one list, so they
      // are removed rather than emptied.
      const hadKeywords = deep && /<meta:keyword\b/.test(xml);
      if (deep) {
        xml = xml.replace(/<meta:keyword\b[^>]*>[\s\S]*?<\/meta:keyword>/g, '')
          .replace(/<meta:keyword\b[^>]*\/>/g, '');
      }
      if (described || hadKeywords) changes.push('Cleared the title, subject, keywords and comments fields');

      // And the dates, for the reason the Office path drops them: between
      // them they say when the work started, how long it ran and when it
      // stopped, which is exactly what a cleaned copy should stop saying.
      const hadDates = deep && /<(?:meta:creation-date|dc:date|meta:print-date)\b/.test(xml);
      if (deep) {
        for (const tag of ['meta:creation-date', 'dc:date', 'meta:print-date']) {
          xml = xml.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'g'), '')
            .replace(new RegExp(`<${tag}\\b[^>]*/>`, 'g'), '');
        }
      }
      if (hadDates) changes.push('Removed the created, modified and last-printed dates');

      // User-defined fields are dropped whole; they hold arbitrary values.
      const before = xml;
      xml = xml.replace(/<meta:user-defined\b[\s\S]*?<\/meta:user-defined>/g, '').replace(/<meta:user-defined\b[^>]*\/>/g, '');
      if (xml !== before) changes.push('Removed the custom fields');
      if (deep) changes.push('Reset the editing duration and save count');
      data = Buffer.from(xml, 'utf8');
    } else if (name === 'content.xml' || name === 'styles.xml') {
      const xml = data.toString('utf8');
      const out = xml.replace(/(<office:change-info>[\s\S]*?)<dc:creator>[\s\S]*?<\/dc:creator>/g, `$1<dc:creator>${ANON}</dc:creator>`);
      if (out !== xml) {
        changes.push('Renamed everyone in tracked changes to "Author"');
        data = Buffer.from(out, 'utf8');
      }
    } else if (/^Pictures\/[^/]+\.(jpe?g|png)$/i.test(name)) {
      const kind = image.sniff(data);
      const stripped = kind === 'jpeg' ? image.stripJpeg(data) : kind === 'png' ? image.stripPng(data) : null;
      if (stripped && stripped.length < data.length) {
        changes.push('Stripped the camera and location data from the embedded photos');
        data = stripped;
      }
    }
    files.push({ name, data, store: name === 'mimetype' });
  }

  changes.push('Flattened the timestamps on every part inside the file');
  return { ok: true, data: zip.write(files, EPOCH), changes: [...new Set(changes)] };
}

// "report.docx" -> "report (scrubbed).docx"
function scrubbedName(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (scrubbed)${name.slice(dot)}` : `${name} (scrubbed)`;
}

module.exports = { scrub, scrubbedName };
