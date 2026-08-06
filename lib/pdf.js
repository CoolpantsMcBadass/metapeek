'use strict';
// PDF. There is no single metadata block: the document information
// dictionary, an XMP packet, and the count of appended revisions each tell
// a different part of the story, so this reads all three.
const zlib = require('zlib');
const X = require('./xml');
const redaction = require('./redaction');
const { uncover } = require('./uncover');
const { looksIdentifying, harvestStrings, usernameFromPath } = require('./report');
const { row } = require('./ooxml');

function parse(buf, report) {
  report.formatFamily = 'pdf';
  const version = /^%PDF-(\d\.\d)/.exec(buf.subarray(0, 16).toString('latin1'));
  report.format = `PDF${version ? ` ${version[1]}` : ''}`;

  const raw = buf.toString('latin1');
  const objects = indexObjects(raw);
  const info = findInfoDict(raw, objects);
  const xmp = findXmp(raw, buf);
  const revisions = countRevisions(raw);

  infoSection(info, report);
  xmpSection(xmp, report);
  structureSection(raw, buf, objects, report, revisions);
  annotations(raw, buf, report);
  redactions(raw, buf, report);
  scanStrings(raw, buf, report);

  report.scrub = {
    supported: false,
    reason: 'A PDF cannot be rewritten safely without a full PDF engine, and a partial edit leaves the old values recoverable in the file.',
    actions: [
      'In Acrobat: Tools > Redact > Sanitize Document, which removes metadata and hidden layers',
      'Or print to a new PDF, which drops the document information but also flattens forms and links',
      'In Preview on Mac: File > Export as PDF makes a fresh copy with much less history',
    ],
  };
  return report;
}

// Map "12 0 obj" to its byte offset so references can be resolved.
function indexObjects(raw) {
  const map = new Map();
  const re = /(?:^|[\s>])(\d{1,7})\s+(\d{1,5})\s+obj\b/g;
  let m;
  while ((m = re.exec(raw))) {
    map.set(`${m[1]} ${m[2]}`, m.index + m[0].indexOf(m[1]));
    if (map.size > 200000) break;
  }
  return map;
}

function objectBody(raw, objects, ref) {
  const off = objects.get(ref);
  if (off == null) return null;
  const end = raw.indexOf('endobj', off);
  return raw.slice(off, end === -1 ? Math.min(off + 65536, raw.length) : end);
}

function findInfoDict(raw, objects) {
  // The newest trailer wins, so walk them from the end of the file.
  const refs = [...raw.matchAll(/\/Info\s+(\d+)\s+(\d+)\s+R/g)].map((m) => `${m[1]} ${m[2]}`);
  for (let i = refs.length - 1; i >= 0; i--) {
    const body = objectBody(raw, objects, refs[i]);
    if (!body) continue;
    const dict = extractDict(body);
    if (dict && Object.keys(dict).length) return resolveRefs(dict, raw, objects);
  }
  // Some producers write the info dictionary inline in the trailer.
  const t = raw.lastIndexOf('trailer');
  if (t >= 0) {
    const dict = extractDict(raw.slice(t, t + 4096));
    if (dict && (dict.Producer || dict.Creator || dict.Author)) return resolveRefs(dict, raw, objects);
  }
  return null;
}

// The value half of a dictionary entry. Held as source and shared by the
// reader and the reference resolver, so the two cannot drift apart on what
// counts as a value. The reference alternative has to come before the plain
// number, or "24 0 R" reads as the number 24.
const VALUE = String.raw`\((?:\\.|[^\\()]|\([^)]*\))*\)|<[0-9A-Fa-f\s]*>|\/[A-Za-z0-9#_.-]+|\d+\s+\d+\s+R|-?[\d.]+|true|false`;
const FIRST_VALUE_RE = new RegExp(`^(?:${VALUE})`);
const REF_RE = /^(\d{1,7})\s+(\d{1,5})\s+R$/;

// One value, from its raw token to the string the report shows.
function decodeValue(v) {
  if (v.startsWith('(')) return decodePdfString(v.slice(1, -1));
  if (v.startsWith('<') && !v.startsWith('<<')) return decodeHexString(v.slice(1, -1));
  if (v.startsWith('/')) return decodeName(v.slice(1));
  return v.trim();
}

// A dictionary value does not have to sit in the dictionary. "/Producer 24 0 R"
// points at an object holding the string, and Quartz PDFContext writes every
// field of the information block that way. Read literally, the producer came
// out as "24 0 R", both dates were lost with it, and the report then found
// nothing identifying left and called the file clean.
//
// Anything that is not a value declines to resolve: a reference to a
// dictionary or a stream returns null and the key is dropped, so this can be
// run over a whole dictionary without a list of which keys to try.
function resolveRefs(dict, raw, objects) {
  for (const [key, value] of Object.entries(dict)) {
    const ref = REF_RE.exec(String(value).trim());
    if (!ref) continue;
    const resolved = followRef(raw, objects, `${ref[1]} ${ref[2]}`, 0);
    // An unresolved reference is a pair of numbers and a letter, which says
    // nothing to a reader. Leaving the field out is better than printing it.
    if (resolved == null) delete dict[key];
    else dict[key] = resolved;
  }
  return dict;
}

// References may point at further references. That is legal and rare, and a
// malformed file can make them a loop, so the chain is walked to a fixed depth.
function followRef(raw, objects, ref, depth) {
  if (depth > 4) return null;
  const body = objectBody(raw, objects, ref);
  if (body == null) return null;
  const marker = body.indexOf('obj');
  const text = (marker === -1 ? body : body.slice(marker + 3)).trim();
  const m = FIRST_VALUE_RE.exec(text);
  if (!m) return null;
  const next = REF_RE.exec(m[0].trim());
  return next ? followRef(raw, objects, `${next[1]} ${next[2]}`, depth + 1) : decodeValue(m[0]);
}

// Step over a literal (…) string and return the index of its closing bracket.
// The brackets nest, and a backslash escapes whatever follows it, so a string
// can legally contain an unbalanced bracket as well as the >> that would
// otherwise look like the end of the dictionary.
function skipString(text, i) {
  let depth = 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return text.length;
}

// Minimal PDF dictionary reader: names, strings, numbers, refs, one level deep.
function extractDict(text) {
  const start = text.indexOf('<<');
  if (start === -1) return null;
  let depth = 0;
  let end = -1;
  for (let i = start; i < text.length - 1; i++) {
    // Strings are stepped over rather than read, so a ">>" or a stray bracket
    // inside a title does not end the dictionary early. It used to, and the
    // fields after it were lost along with it.
    if (text[i] === '(') { i = skipString(text, i); continue; }
    if (text[i] === '<' && text[i + 1] === '<') { depth++; i++; }
    else if (text[i] === '>' && text[i + 1] === '>') { depth--; i++; if (!depth) { end = i + 1; break; } }
  }
  const body = text.slice(start + 2, end === -1 ? text.length : end - 2);
  const out = {};
  const re = new RegExp(String.raw`\/([A-Za-z0-9#_.-]+)\s*(${VALUE})`, 'g');
  let m;
  while ((m = re.exec(body))) {
    out[decodeName(m[1])] = decodeValue(m[2]);
  }
  return out;
}

const decodeName = (s) => s.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

function decodePdfString(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') { out.push(s.charCodeAt(i)); continue; }
    const c = s[++i];
    const map = { n: 10, r: 13, t: 9, b: 8, f: 12 };
    if (c in map) out.push(map[c]);
    else if (c >= '0' && c <= '7') {
      let oct = c;
      while (oct.length < 3 && s[i + 1] >= '0' && s[i + 1] <= '7') oct += s[++i];
      out.push(parseInt(oct, 8));
    } else if (c === '\n') { /* line continuation */ }
    else out.push(s.charCodeAt(i));
  }
  return finishString(Buffer.from(out));
}

function decodeHexString(s) {
  const hex = s.replace(/[^0-9A-Fa-f]/g, '');
  return finishString(Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex'));
}

// A PDF string is either bytes in the document's own encoding, or UTF-16 big
// endian announced by a byte-order mark.
function finishString(b) {
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    // swap16 wants a whole number of 16-bit units and works in place. A
    // malformed string with an odd byte count used to throw out of here and
    // take the rest of the PDF's analysis with it, so the stray byte is
    // dropped instead, and the swap happens on a copy.
    const body = b.subarray(2, b.length - ((b.length - 2) % 2));
    return Buffer.from(body).swap16().toString('ucs2').replace(/\0+$/, '');
  }
  return b.toString('latin1').replace(/\0+$/, '');
}

// D:20240315094122-04'00' — an unpunctuated digit run, unlike ISO 8601.
function pdfDate(s) {
  const str = String(s || '').trim();
  // An ISO date would otherwise be read as a bare year plus a timezone.
  if (/^\d{4}-\d{2}/.test(str)) {
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  }
  const m = /^D?:?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([+-Z])(\d{2})'?(\d{2})?)?/.exec(str);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, sign, oh, om] = m;
  let ms = Date.UTC(+y, (+mo || 1) - 1, +d || 1, +h || 0, +mi || 0, +sec || 0);
  if (sign && sign !== 'Z') {
    const offset = ((+oh || 0) * 60 + (+om || 0)) * 60000;
    ms += sign === '+' ? -offset : offset;
  }
  const date = new Date(ms);
  return isNaN(date.getTime()) || date.getUTCFullYear() < 1980 || date.getUTCFullYear() > 2200 ? null : date;
}

function infoSection(info, report) {
  if (!info) {
    report.note('This PDF has no document information block, which usually means it was stripped or generated by a minimal tool.');
    return;
  }
  report.person(info.Author, 'Listed as author', 'document information');
  report.producer = info.Producer || info.Creator || null;
  report.time('Created', pdfDate(info.CreationDate), 'document information');
  report.time('Last modified', pdfDate(info.ModDate), 'document information');

  if (info.Creator && /[\\\/]/.test(info.Creator)) report.path(info.Creator, 'named in metadata', 'document information');
  if (info.Title && /[\\\/]/.test(info.Title) && info.Title.length > 12) report.path(info.Title, 'named in metadata', 'document information');

  report.group('Document information', [
    row('Title', info.Title, 'PDFs often keep the original file path or the source document name here, long after the file has been renamed.'),
    row('Author', info.Author),
    row('Subject', info.Subject),
    row('Keywords', info.Keywords),
    row('Created with', info.Creator, 'The program the content was authored in, before it became a PDF.'),
    row('Converted by', info.Producer, 'The program that produced the actual PDF. Together with Created with, this is a fingerprint of the toolchain.'),
    row('Company', info.Company),
    row('Created', pdfDate(info.CreationDate) ? pdfDate(info.CreationDate).toISOString() : info.CreationDate),
    row('Modified', pdfDate(info.ModDate) ? pdfDate(info.ModDate).toISOString() : info.ModDate),
    row('Trapped', info.Trapped === 'True' ? 'Yes' : null),
  ]);

  if (info.Company) report.org(info.Company, 'document information');
}

// XMP is where Adobe tools record a per-application edit history.
function findXmp(raw, buf) {
  const packets = [];
  let i = 0;
  while ((i = raw.indexOf('<x:xmpmeta', i)) !== -1) {
    const end = raw.indexOf('</x:xmpmeta>', i);
    if (end === -1) break;
    packets.push(raw.slice(i, end + 12));
    i = end + 12;
    if (packets.length > 20) break;
  }
  if (packets.length) return packets;
  // Modern PDFs compress the metadata stream; look inside the deflated ones.
  for (const s of inflatedStreams(raw, buf, 40)) {
    const j = s.indexOf('<x:xmpmeta');
    if (j !== -1) {
      const end = s.indexOf('</x:xmpmeta>', j);
      if (end !== -1) packets.push(s.slice(j, end + 12));
    }
  }
  return packets;
}

function* inflatedStreams(raw, buf, limit) {
  let count = 0;
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(raw)) && count < limit) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end === -1) continue;
    const slice = buf.subarray(start, end);
    if (slice.length < 8 || slice.length > 8_000_000) continue;
    try {
      const out = zlib.inflateSync(slice);
      count++;
      yield out.toString('latin1');
    } catch { /* not a flate stream, or encrypted */ }
  }
}

// A PDF can hold several XMP packets: one for the document, plus one for
// every embedded font or image. The font packets carry their foundry's
// dates, which would otherwise be read as the document's own.
function pickDocumentPacket(packets) {
  let best = null;
  let bestScore = -1;
  for (const p of packets) {
    let score = 0;
    if (/pdf:Producer/.test(p)) score += 3;
    if (/xmpMM:DocumentID/.test(p)) score += 3;
    if (/xmp:CreatorTool/.test(p)) score += 2;
    if (/dc:title|dc:creator/.test(p)) score += 1;
    if (/stFnt:|xmpTPg:|xmpG:|<xmpTPg:Fonts/.test(p)) score -= 5; // font or artwork packet
    if (score > bestScore || (score === bestScore && best && p.length > best.length)) {
      best = p;
      bestScore = score;
    }
  }
  return bestScore >= 0 ? best : null;
}

function xmpSection(packets, report) {
  if (!packets || !packets.length) return;
  const xmp = pickDocumentPacket(packets);
  if (!xmp) return;
  const g = (t) => X.text(xmp, t) || X.attrOf(xmp, 'Description', t);

  const creatorTool = g('xmp:CreatorTool');
  const docId = g('xmpMM:DocumentID') || g('xmpMM:OriginalDocumentID');
  const instanceId = g('xmpMM:InstanceID');
  const rights = g('dc:rights');
  const dcCreator = X.text(xmp, 'dc:creator');

  if (dcCreator) X.stripTags(dcCreator).split(/\s*[,;]\s*/).forEach((n) => report.person(n, 'Listed as author', 'XMP metadata'));
  // XMP dates are ISO 8601, not the PDF D:… format, so they parse directly.
  report.time('Created', g('xmp:CreateDate'), 'XMP metadata');
  report.time('Last modified', g('xmp:ModifyDate'), 'XMP metadata');
  report.time('Metadata last touched', g('xmp:MetadataDate'), 'XMP metadata');

  report.group('XMP metadata', [
    row('Created with', creatorTool),
    row('Document ID', docId, 'A permanent ID that stays the same across saves and copies. Two PDFs sharing this ID came from the same original, even if everything else was changed.'),
    row('Instance ID', instanceId, 'Changes on every save, unlike the document ID.'),
    row('Title', X.stripTags(X.text(xmp, 'dc:title') || '') || null),
    row('Author', X.stripTags(dcCreator || '') || null),
    row('Rights', X.stripTags(rights || '') || null),
    row('Producer', g('pdf:Producer')),
    row('Keywords', g('pdf:Keywords')),
  ]);

  // xmpMM:History is a genuine edit log, one entry per save in Adobe tools.
  const events = X.elements(xmp, 'li').length ? historyEvents(xmp) : [];
  if (events.length) {
    report.group('Edit history recorded in the file', events.map((e) =>
      row(e.when ? e.when.slice(0, 19).replace('T', ' ') : 'unknown time', [e.action, e.agent].filter(Boolean).join(' — '))));
    events.forEach((e) => { if (e.when) report.time(`History: ${e.action || 'saved'}`, e.when, 'XMP history', e.agent); });
    report.leak('medium', 'The file carries its own edit history',
      `${events.length} recorded step${events.length === 1 ? '' : 's'}, each with a timestamp and the software that performed it. This survives renaming and copying.`,
      'XMP metadata',
      'Sanitizing the PDF in Acrobat removes it.');
  }
}

function historyEvents(xmp) {
  const out = [];
  const re = /<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>|<rdf:li\b([^>]*stEvt:[^>]*)\/>/g;
  let m;
  while ((m = re.exec(xmp))) {
    const body = m[1] || '';
    const attrs = m[2] || '';
    const pick = (t) => X.text(body, t) || X.attr1(attrs, t);
    const action = pick('stEvt:action');
    const when = pick('stEvt:when');
    const agent = pick('stEvt:softwareAgent');
    if (action || when || agent) out.push({ action, when, agent });
    if (out.length > 60) break;
  }
  return out;
}

// Objects that declare themselves a page. The lookahead keeps /Type /Pages,
// which is the tree node above them and would double the count, out of it.
const PAGE_RE = /\/Type\s*\/Page(?![s\w])/g;

// The page tree node states its own total, which is the answer when the
// pages themselves are out of reach.
const PAGES_COUNT_RE = /\/Type\s*\/Pages\b[\s\S]{0,200}?\/Count\s+(\d+)/;

// How many pages, from whichever of the three places still has the answer.
//
// From PDF 1.5 onwards the page objects are usually packed into a compressed
// object stream, so a scan of the file as text finds none of them at all and
// used to report no page count for most modern files. When that happens the
// streams are inflated and asked instead.
function countPages(raw, buf) {
  const direct = (raw.match(PAGE_RE) || []).length;
  if (direct) return direct;

  for (const s of inflatedStreams(raw, buf, 40)) {
    const inside = (s.match(PAGE_RE) || []).length;
    if (inside) return inside;
    const declared = PAGES_COUNT_RE.exec(s);
    if (declared) return +declared[1];
  }
  const declared = PAGES_COUNT_RE.exec(raw);
  return declared ? +declared[1] : 0;
}

function structureSection(raw, buf, objects, report, revisions) {
  const encrypted = /\/Encrypt\s/.test(raw);
  const hasJs = /\/JavaScript|\/JS\s*[(<]/.test(raw);
  const hasLaunch = /\/Launch\b/.test(raw);
  const hasEmbedded = /\/EmbeddedFile|\/Filespec/.test(raw);
  const hasForm = /\/AcroForm/.test(raw);
  const hasXfa = /\/XFA/.test(raw);
  const pages = countPages(raw, buf);
  const signed = /\/Type\s*\/Sig\b|\/ByteRange/.test(raw);

  report.stats.pages = pages || null;
  // A PDF has no save counter. Appended revisions are the closest thing, and
  // a single one just means the file was written once.
  report.effort.appendedSaves = revisions - 1;
  report.effort.revisions = revisions > 1 ? revisions : null;

  report.group('Structure', [
    row('Pages', pages || null),
    row('Objects', objects.size),
    row('Times saved after the first version', revisions - 1 > 0 ? revisions - 1 : null,
      'Every time a PDF is edited and saved without being rewritten, the changes are appended and the old version stays underneath. Counting the end-of-file markers counts those saves.'),
    row('Encrypted', encrypted ? 'Yes' : null, 'Even a PDF with no password can carry encryption that restricts printing or copying.'),
    row('Digitally signed', signed ? 'Yes' : null),
    row('Interactive form', hasForm ? (hasXfa ? 'Yes (XFA)' : 'Yes') : null),
    row('Contains JavaScript', hasJs ? 'Yes' : null),
    row('Embedded files', hasEmbedded ? 'Yes' : null),
  ]);

  if (revisions > 1) {
    report.leak('high', `This PDF has been saved ${revisions - 1} time${revisions - 1 === 1 ? '' : 's'} on top of the original`,
      'PDFs record edits by appending them, leaving every earlier version intact inside the same file. Text that looks deleted, and content that looks covered up, can usually be recovered from the earlier layers.',
      'file structure',
      'If anything was removed or redacted, re-export the PDF as a flat copy before sending it.');
  }
  if (hasJs) {
    report.leak('medium', 'This PDF contains JavaScript',
      'PDFs can run scripts when opened. This is legitimate in forms, and is also how malicious PDFs work.',
      'file structure', 'Be cautious opening it if you were not expecting a form.');
  }
  if (hasEmbedded) {
    report.leak('medium', 'Other files are attached inside this PDF',
      'A PDF can carry whole documents as attachments, which most viewers do not show unless you look for them.',
      'file structure', 'Open the attachments pane in your PDF reader to see them.');
  }
  if (hasLaunch) {
    report.leak('high', 'This PDF asks to run a program',
      'A Launch action tells the reader to open an external application or file. Modern readers block this, but its presence is unusual.',
      'file structure', 'Treat the file as untrusted unless you know where it came from.');
  }
}

// Comment and markup authors are stored on each annotation.
function annotations(raw, buf, report) {
  const authors = new Map();
  const collect = (text) => {
    const re = /\/Subtype\s*\/(Text|Highlight|Popup|FreeText|Square|StrikeOut|Underline|Ink|Stamp|Caret)\b[\s\S]{0,600}?\/T\s*(\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f]*>)/g;
    let m;
    while ((m = re.exec(text))) {
      const v = m[2].startsWith('(') ? decodePdfString(m[2].slice(1, -1)) : decodeHexString(m[2].slice(1, -1));
      if (v && v.length < 80) authors.set(v, (authors.get(v) || 0) + 1);
      if (authors.size > 40) return;
    }
  };
  collect(raw);
  if (!authors.size) for (const s of inflatedStreams(raw, buf, 25)) collect(s);
  if (!authors.size) return;

  const rows = [];
  for (const [name, n] of authors) {
    report.person(name, 'Left comments or markup', 'annotations');
    rows.push(row(name, `${n} annotation${n === 1 ? '' : 's'}`));
  }
  report.group('Comment and markup authors', rows);
  report.leak('high', 'Comments and markup are still in this PDF',
    `${authors.size} ${authors.size === 1 ? 'person has' : 'people have'} left annotations, each stamped with their name. Annotations stay in the file even when the comment pane is closed.`,
    'annotations',
    'In Acrobat: Comments pane > options > Delete All Comments, or flatten the file on export.');
}

// Whether the black boxes on this document are redactions or decoration.
//
// Removing text and drawing over the gap is a redaction. Drawing over the gap
// is not, and the two look identical on screen: the words stay in the file,
// selectable, and any reader will copy them out. This is the question a
// records request turns on and no metadata tool answers it.
function redactions(raw, buf, report) {
  // Acrobat marks redactions as annotations first and only removes the text
  // when you apply them. An unapplied mark is the whole failure in one field.
  const marked = (raw.match(/\/Subtype\s*\/Redact\b/g) || []).length;
  if (marked) {
    report.leak('high', `${marked} redaction${marked === 1 ? '' : 's'} marked but never applied`,
      `This file carries ${marked} redaction annotation${marked === 1 ? '' : 's'}. Those are the marks made before the text is removed, and applying them is a separate step. The text underneath is still here.`,
      'redaction annotations',
      'Open it in Acrobat and use Redact > Apply, then check the result.');
  }

  const contents = [...inflatedStreams(raw, buf, 60)];
  if (!contents.length) return;

  const found = redaction.inspect(contents);
  report.redaction = found;

  if (found.covered) {
    // Every stream in the file is read, including the ones an earlier save
    // replaced, so on a file that has been saved over it cannot be said which
    // version a box belongs to.
    const layered = report.effort.appendedSaves > 0
      ? ' This file has been saved over since it was written and the earlier versions are still inside it, so some of these boxes may belong to a version that is no longer the one on screen.'
      : '';
    report.leak('high', `${found.covered} black box${found.covered === 1 ? '' : 'es'} with text still underneath`,
      `Text begins inside ${found.covered === 1 ? 'a filled black rectangle' : `${found.covered} filled black rectangles`} on this document. Covering words with a box does not remove them: they stay in the file and any reader will select and copy them. A redaction has to delete the text first and draw the box second.${layered}`,
      'page contents',
      'Redact properly in Acrobat, or flatten the pages to images, and check the result by selecting the text over the box.');
    // Offered so the failure can be shown to somebody rather than only
    // described. It reveals nothing a reader could not already select.
    report.uncover = {
      available: true,
      boxes: found.covered,
      what: 'Writes a copy with the covering boxes taken off, so what is underneath can be seen and shown. The words are already in the file and any reader will copy them out; this only stops the boxes hiding them on the page.',
    };
  } else if (found.darkBoxes && !found.pagesWithText) {
    report.note(`This document has ${found.darkBoxes} filled black rectangle${found.darkBoxes === 1 ? '' : 's'} and no text layer at all, so there is nothing underneath them to recover. That is what a properly flattened redaction looks like.`);
  } else if (found.darkBoxes) {
    report.note(`This document has ${found.darkBoxes} filled black rectangle${found.darkBoxes === 1 ? '' : 's'}, and no text starts inside any of them. As far as the page description goes, nothing is hidden under them.`);
  } else if (!found.pagesWithText) {
    // The answer a records requester actually wants about a document that
    // arrived as pictures of pages: there is nothing to select, so nothing
    // survives under whatever was painted over it.
    report.note('This document has no text layer: the pages are images, so there are no words in it to select, copy or recover. Anything blacked out before it was flattened is genuinely gone, and anything still legible would have to be read by eye.');
  }
}

function scanStrings(raw, buf, report) {
  const found = harvestStrings(raw);
  const paths = [...found.unc, ...found.winPaths, ...found.macPaths].filter((p) => p.length > 10);
  for (const p of paths.slice(0, 25)) {
    report.path(p, 'found in file contents', 'PDF internals');
    const u = usernameFromPath(p);
    if (u && looksIdentifying(u)) report.person(u, 'Username inside a stored file path', 'PDF internals');
  }
  found.emails.slice(0, 20).forEach((e) => report.email(e, 'PDF internals'));
  if (paths.length) {
    report.group('Locations recorded inside the file', paths.slice(0, 20).map((p) => row('Path', p)), { collapsed: true });
  }
}

// The byte ranges covered by stream objects. Everything inside one is
// compressed data, an embedded file, or an image: bytes that happen to read
// as PDF syntax when the file is scanned as text, without being any.
function streamRanges(raw) {
  const ranges = [];
  const re = /\bstream\r?\n/g;
  let m;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end === -1) break;
    ranges.push([start, end]);
    re.lastIndex = end;
  }
  return ranges;
}

// Count how many times this PDF has been written.
//
// Each save appends its changes and ends with its own %%EOF, so the markers
// are the saves. Counting every occurrence of those four characters
// overcounts though, and this figure carries a high-severity finding that
// tells the reader deleted text may be recoverable, so a false one is
// expensive: a PDF with another PDF attached to it brings a second %%EOF
// that was never a save of this document. Markers inside a stream object are
// therefore not counted.
function countRevisions(raw) {
  const streams = streamRanges(raw);
  const inStream = (at) => streams.some(([from, to]) => at >= from && at < to);
  let saves = 0;
  const re = /%%EOF/g;
  let m;
  while ((m = re.exec(raw))) {
    if (!inStream(m.index)) saves++;
  }
  return Math.max(1, saves);
}

module.exports = { parse, pdfDate, extractDict };
