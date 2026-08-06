'use strict';
// Just enough of Apple's binary property list to read a small dictionary.
//
// iWork keeps its document metadata in two of these, and they are the only
// part of a Pages, Numbers or Keynote file that is readable without decoding
// the protobuf-inside-Snappy that holds the document itself.
//
// Format: the magic "bplist00", then the objects, then an offset table, then
// a 32-byte trailer saying how wide the offsets and references are and where
// the table starts. Every object begins with a marker byte whose high nibble
// is the type and whose low nibble is either the length or a signal that the
// length follows as its own integer object.

const MAGIC = 'bplist00';

const isBinaryPlist = (buf) => buf.length > 40 && buf.subarray(0, 8).toString('latin1') === MAGIC;

function readUInt(buf, off, size) {
  let n = 0;
  for (let i = 0; i < size; i++) n = n * 256 + buf[off + i];
  return n;
}

function parse(buf) {
  if (!isBinaryPlist(buf)) return null;

  const trailer = buf.length - 32;
  const offsetSize = buf[trailer + 6];
  const refSize = buf[trailer + 7];
  const count = readUInt(buf, trailer + 8, 8);
  const rootRef = readUInt(buf, trailer + 16, 8);
  const tableStart = readUInt(buf, trailer + 24, 8);
  if (!offsetSize || !refSize || count > 100000) return null;

  const offsets = [];
  for (let i = 0; i < count; i++) offsets.push(readUInt(buf, tableStart + i * offsetSize, offsetSize));

  // Cycles are possible in a malformed file, and a plist deep enough to
  // matter is not one of these anyway.
  const seen = new Set();

  function object(ref, depth) {
    if (depth > 12 || ref >= offsets.length || seen.has(`${ref}@${depth}`)) return null;
    seen.add(`${ref}@${depth}`);
    let off = offsets[ref];
    const marker = buf[off];
    const type = marker >> 4;
    let length = marker & 0x0f;
    off += 1;

    // A low nibble of 0xf means the real length is the next object, which is
    // an integer.
    const readLength = () => {
      if (length !== 0x0f) return;
      const sizeMarker = buf[off];
      const bytes = 1 << (sizeMarker & 0x0f);
      off += 1;
      length = readUInt(buf, off, bytes);
      off += bytes;
    };

    switch (type) {
      case 0x0:
        return marker === 0x08 ? false : marker === 0x09 ? true : null;
      case 0x1: {                                   // integer
        const bytes = 1 << length;
        return readUInt(buf, off, bytes);
      }
      case 0x2:                                     // real
        return length === 2 ? buf.readFloatBE(off) : buf.readDoubleBE(off);
      case 0x3:                                     // date, seconds from 2001
        return new Date(Date.UTC(2001, 0, 1) + buf.readDoubleBE(off) * 1000);
      case 0x4:                                     // raw data
        readLength();
        return buf.subarray(off, off + length);
      case 0x5:                                     // ASCII string
        readLength();
        return buf.subarray(off, off + length).toString('latin1');
      case 0x6: {                                   // UTF-16BE string
        readLength();
        const raw = buf.subarray(off, off + length * 2);
        return Buffer.from(raw).swap16().toString('ucs2');
      }
      case 0xa: case 0xc: {                         // array, set
        readLength();
        const out = [];
        for (let i = 0; i < length; i++) out.push(object(readUInt(buf, off + i * refSize, refSize), depth + 1));
        return out;
      }
      case 0xd: {                                   // dictionary
        readLength();
        const out = {};
        for (let i = 0; i < length; i++) {
          const key = object(readUInt(buf, off + i * refSize, refSize), depth + 1);
          const value = object(readUInt(buf, off + (length + i) * refSize, refSize), depth + 1);
          if (typeof key === 'string') out[key] = value;
        }
        return out;
      }
      default:
        return null;
    }
  }

  try {
    return object(rootRef, 0);
  } catch {
    return null;
  }
}

// The XML form, which is what BuildVersionHistory.plist happens to use. Only
// the shapes those files actually contain: an array of strings.
function parseXmlStrings(text) {
  return [...String(text).matchAll(/<string>([\s\S]*?)<\/string>/g)]
    .map((m) => m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim())
    .filter(Boolean);
}

module.exports = { parse, isBinaryPlist, parseXmlStrings };
