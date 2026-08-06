'use strict';
// Takes the covering boxes off a PDF whose redaction never removed the text.
//
// This reveals nothing that was not already there. A box painted over words
// leaves the words in the file: any reader will select and copy them, and
// pdftotext prints them without being asked. What this does is make that
// visible on the page, which is what you need to show somebody that their
// redaction did not work, or to check your own before it goes out.
//
// It only ever removes rectangles that lib/redaction.js has decided are
// sitting on top of text. A box with nothing under it is left alone, so a
// document whose redaction was done properly comes back unchanged and is
// reported as such rather than quietly rewritten.
//
// The original bytes are never edited. PDF has a mechanism for exactly this:
// an incremental update appends new versions of the objects that changed,
// then a cross-reference section pointing at them and a trailer chaining back
// to the old one. The old page is still in the file, which is right — the
// point here is to reveal, not to launder.

const zlib = require('zlib');
const redaction = require('./redaction');

// Content streams live in ordinary objects. This walks them rather than
// scanning for "stream", so each one can be put back under its own number.
function* streamObjects(raw, buf) {
  const re = /(\d{1,7})\s+(\d{1,5})\s+obj\b/g;
  let m;
  while ((m = re.exec(raw))) {
    const dictEnd = raw.indexOf('stream', m.index);
    const objEnd = raw.indexOf('endobj', m.index);
    if (dictEnd === -1 || (objEnd !== -1 && objEnd < dictEnd)) continue;
    const dict = raw.slice(m.index, dictEnd);
    // Only the simple case: a length written in the object itself. A length
    // held somewhere else would have to be rewritten there too.
    const len = /\/Length\s+(\d+)/.exec(dict);
    if (!len) continue;
    const after = /^stream\r?\n/.exec(raw.slice(dictEnd));
    if (!after) continue;
    const start = dictEnd + after[0].length;
    const flate = /\/Filter\s*\/FlateDecode/.test(dict);
    const other = /\/Filter/.test(dict) && !flate;
    yield {
      num: +m[1], gen: +m[2], dict, flate, other,
      data: buf.subarray(start, start + (+len[1])),
    };
  }
}

function decode(obj) {
  if (obj.other) return null;
  if (!obj.flate) return obj.data.toString('latin1');
  try {
    return zlib.inflateSync(obj.data).toString('latin1');
  } catch {
    return null;
  }
}

// Blanks the rectangles that are covering text, leaving everything else in
// the stream byte for byte where it was. Whitespace rather than deletion so
// nothing else in the page shifts, and so a diff of the two streams shows
// exactly what was taken out.
function uncoverContent(content) {
  const scan = redaction.scanContent(content);
  const boxes = redaction.hiding(scan);
  if (!boxes.length) return null;
  let out = content;
  for (const b of boxes) {
    out = out.slice(0, b.from) + ' '.repeat(b.to - b.from) + out.slice(b.to);
  }
  return { text: out, removed: boxes.length };
}

function lastTrailer(raw) {
  const at = raw.lastIndexOf('trailer');
  if (at === -1) return null;
  const open = raw.indexOf('<<', at);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < raw.length - 1; i++) {
    if (raw[i] === '<' && raw[i + 1] === '<') { depth++; i++; }
    else if (raw[i] === '>' && raw[i + 1] === '>') { depth--; i++; if (!depth) return raw.slice(open, i + 1); }
  }
  return null;
}

// From PDF 1.5 the cross-reference can be a compressed stream object instead
// of a table, and an update has to be written in whichever form the file
// already uses. Which one it is is decided by looking at what the last
// startxref actually points at.
function crossReference(raw) {
  const found = /startxref\s+(\d+)\s*%%EOF\s*$/.exec(raw.slice(-2048));
  if (!found) return null;
  const at = +found[1];
  const table = /^\s*xref\b/.test(raw.slice(at, at + 16));
  // /Root lives in the trailer for a table, and in the stream's own dictionary
  // for the other form.
  const dict = table ? lastTrailer(raw) : raw.slice(at, raw.indexOf('stream', at) + 1);
  const root = dict && /\/Root\s+(\d+\s+\d+\s+R)/.exec(dict);
  if (!root) return null;
  return { prev: at, table, root: root[1] };
}

// The binary form: one row per object, widths declared in /W. Type 1 means an
// object that is present, at this offset, with this generation.
function xrefStream(entries, num, size, root, prev) {
  const rows = Buffer.alloc(entries.length * 7);
  entries.forEach((e, i) => {
    rows[i * 7] = 1;
    rows.writeUInt32BE(e.offset, i * 7 + 1);
    rows.writeUInt16BE(e.gen, i * 7 + 5);
  });
  const body = zlib.deflateSync(rows);
  const index = entries.map((e) => `${e.num} 1`).join(' ');
  const head = `${num} 0 obj<</Type/XRef/Size ${size}/Root ${root}/Prev ${prev}`
    + `/W[1 4 2]/Index[${index}]/Filter/FlateDecode/Length ${body.length}>>stream\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), body, Buffer.from('\nendstream\nendobj\n', 'latin1')]);
}

function uncover(buf) {
  const raw = buf.toString('latin1');

  const xref = crossReference(raw);
  if (!xref) {
    return { ok: false, reason: 'The end of this PDF is not in a shape this can append to safely. The text is selectable on the page exactly as it stands, so it can be copied out instead.' };
  }

  const rewritten = [];
  for (const obj of streamObjects(raw, buf)) {
    const content = decode(obj);
    // A content stream is the only thing with rectangles in it. Anything that
    // does not decode, or is an image, simply has none and is skipped.
    if (!content || !/\bre\b/.test(content)) continue;
    const done = uncoverContent(content);
    if (!done) continue;
    rewritten.push({ obj, text: done.text, removed: done.removed });
  }

  if (!rewritten.length) {
    return { ok: false, reason: 'Nothing on these pages is covering text, so there is nothing to take off.' };
  }

  // The appended section: each changed stream under its own number, then a
  // cross-reference for them, then a trailer chaining back to the old one.
  const parts = [buf];
  let at = buf.length;
  if (!/[\r\n]$/.test(raw)) { parts.push(Buffer.from('\n', 'latin1')); at += 1; }

  const entries = [];
  let removed = 0;
  for (const { obj, text, removed: n } of rewritten) {
    removed += n;
    const body = zlib.deflateSync(Buffer.from(text, 'latin1'));
    const head = Buffer.from(`${obj.num} ${obj.gen} obj<</Length ${body.length}/Filter/FlateDecode>>stream\n`, 'latin1');
    const tail = Buffer.from('\nendstream\nendobj\n', 'latin1');
    entries.push({ num: obj.num, gen: obj.gen, offset: at });
    parts.push(head, body, tail);
    at += head.length + body.length + tail.length;
  }

  entries.sort((a, b) => a.num - b.num);
  const highest = Math.max(...entries.map((e) => e.num));

  if (xref.table) {
    let table = 'xref\n';
    for (const e of entries) {
      table += `${e.num} 1\n${String(e.offset).padStart(10, '0')} ${String(e.gen).padStart(5, '0')} n \n`;
    }
    table += `trailer\n<</Size ${highest + 1}/Root ${xref.root}/Prev ${xref.prev}>>\nstartxref\n${at}\n%%EOF\n`;
    parts.push(Buffer.from(table, 'latin1'));
  } else {
    // The cross-reference stream is itself an object and has to appear in its
    // own table, so it takes the next free number and its own offset.
    const num = highest + 1;
    entries.push({ num, gen: 0, offset: at });
    entries.sort((a, b) => a.num - b.num);
    const section = xrefStream(entries, num, num + 1, xref.root, xref.prev);
    parts.push(section, Buffer.from(`startxref\n${at}\n%%EOF\n`, 'latin1'));
  }

  return { ok: true, data: Buffer.concat(parts), removed, pages: rewritten.length };
}

// The name says what it is. "unredacted" would be wrong twice over: nothing
// was redacted, and the file is not a cleaner version of anything.
function uncoveredName(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (uncovered)${name.slice(dot)}` : `${name} (uncovered)`;
}

module.exports = { uncover, uncoveredName, uncoverContent };
