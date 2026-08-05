'use strict';
// EXIF/PNG metadata. Images matter twice over: on their own, and because
// Office documents carry the photos you pasted into them, EXIF intact.
const zlib = require('zlib');

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

const IFD0_TAGS = {
  0x010e: 'ImageDescription', 0x010f: 'Make', 0x0110: 'Model', 0x0131: 'Software',
  0x0132: 'DateTime', 0x013b: 'Artist', 0x8298: 'Copyright', 0x9c9b: 'XPTitle',
  0x9c9c: 'XPComment', 0x9c9d: 'XPAuthor', 0x9c9e: 'XPKeywords', 0x9c9f: 'XPSubject',
};
const EXIF_TAGS = {
  0x9003: 'DateTimeOriginal', 0x9004: 'DateTimeDigitized', 0xa431: 'BodySerialNumber',
  0xa433: 'LensMake', 0xa434: 'LensModel', 0xa435: 'LensSerialNumber',
  0xa420: 'ImageUniqueID', 0x9286: 'UserComment', 0x882a: 'OffsetTime',
};
const GPS_TAGS = {
  0x0001: 'GPSLatitudeRef', 0x0002: 'GPSLatitude', 0x0003: 'GPSLongitudeRef',
  0x0004: 'GPSLongitude', 0x0005: 'GPSAltitudeRef', 0x0006: 'GPSAltitude',
  0x0007: 'GPSTimeStamp', 0x001d: 'GPSDateStamp', 0x001b: 'GPSProcessingMethod',
};

function readValue(buf, base, entryOff, le) {
  const type = le ? buf.readUInt16LE(entryOff + 2) : buf.readUInt16BE(entryOff + 2);
  const count = le ? buf.readUInt32LE(entryOff + 4) : buf.readUInt32BE(entryOff + 4);
  const unit = TYPE_SIZE[type];
  if (!unit || count > 100000) return null;
  const bytes = unit * count;
  let off = entryOff + 8;
  if (bytes > 4) {
    const ptr = le ? buf.readUInt32LE(entryOff + 8) : buf.readUInt32BE(entryOff + 8);
    off = base + ptr;
  }
  if (off < 0 || off + bytes > buf.length) return null;

  const num = (i) => {
    const p = off + i * unit;
    switch (type) {
      case 1: case 7: return buf[p];
      case 3: return le ? buf.readUInt16LE(p) : buf.readUInt16BE(p);
      case 4: return le ? buf.readUInt32LE(p) : buf.readUInt32BE(p);
      case 9: return le ? buf.readInt32LE(p) : buf.readInt32BE(p);
      case 5: {
        const n = le ? buf.readUInt32LE(p) : buf.readUInt32BE(p);
        const d = le ? buf.readUInt32LE(p + 4) : buf.readUInt32BE(p + 4);
        return d ? n / d : 0;
      }
      case 10: {
        const n = le ? buf.readInt32LE(p) : buf.readInt32BE(p);
        const d = le ? buf.readInt32LE(p + 4) : buf.readInt32BE(p + 4);
        return d ? n / d : 0;
      }
      default: return 0;
    }
  };

  if (type === 2) return asciiValue(buf.subarray(off, off + bytes));
  if (type === 7) return decodeUndefined(buf.subarray(off, off + bytes), le);
  const vals = [];
  for (let i = 0; i < count; i++) vals.push(num(i));
  return count === 1 ? vals[0] : vals;
}

// Control characters that have no business in a field meant to be read.
// eslint-disable-next-line no-control-regex
const UNREADABLE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

// An EXIF text value, or nothing if it does not read as text.
//
// These fields are offsets into the block, and a camera that writes them
// wrongly, or a block that has been truncated, points this at arbitrary
// bytes. Those came back as the camera's name, and worse: the Artist tag
// feeds the list of people, so a stray byte run became somebody attached to
// the document. Reporting a person who is not there is the one mistake this
// tool cannot afford, so a value that is not readable is treated as absent.
function asciiValue(raw) {
  const s = raw.toString('latin1').replace(/\0+$/, '').trim();
  if (!s || UNREADABLE.test(s)) return null;
  return s;
}

// The 8-byte character-set marker EXIF puts in front of an UNDEFINED value.
// UserComment is the one that matters here: a camera or a phone writes one of
// these four, then the comment itself.
const CHARSET_IDS = ['ASCII\0\0\0', 'UNICODE\0', 'JIS\0\0\0\0\0', '\0\0\0\0\0\0\0\0'];

// Read an UNDEFINED (type 7) value as text, without the marker. Leaving the
// marker on is not harmless: it shows up in the report as part of what the
// person wrote, so a comment reads "ASCIIMeet me at the pier".
function decodeUndefined(raw, le) {
  let body = raw;
  let unicode = false;
  if (raw.length >= 8) {
    const id = CHARSET_IDS.find((c) => c === raw.subarray(0, 8).toString('latin1'));
    if (id) {
      body = raw.subarray(8);
      unicode = id.startsWith('UNICODE');
    }
  }

  let text;
  if (unicode) {
    // UCS-2 in the byte order of the TIFF header. Node decodes little-endian,
    // so a big-endian block is byte-swapped first, on a copy: swap16 works in
    // place and this is a view onto the file. An odd trailing byte is dropped
    // rather than allowed to throw.
    const even = Buffer.from(body.subarray(0, body.length - (body.length % 2)));
    text = (le ? even : even.swap16()).toString('ucs2');
  } else {
    text = body.toString('latin1');
  }
  // Padding is NULs, and a camera that wrote UTF-16 without saying so leaves
  // them between the letters too, so they all come out.
  text = text.replace(/\0/g, '').trim();
  if (text.length <= 2 || UNREADABLE.test(text)) return null;
  return text;
}

function decodeXP(v) {
  if (!Array.isArray(v)) return null;
  const b = Buffer.from(v);
  const s = b.toString('ucs2').replace(/\0+$/, '').trim();
  return !s || UNREADABLE.test(s) ? null : s;
}

function readIFD(buf, base, ifdOff, le, tags, out) {
  if (ifdOff + 2 > buf.length) return null;
  const n = le ? buf.readUInt16LE(ifdOff) : buf.readUInt16BE(ifdOff);
  if (n > 512) return null;
  const pointers = {};
  for (let i = 0; i < n; i++) {
    const e = ifdOff + 2 + i * 12;
    if (e + 12 > buf.length) break;
    const tag = le ? buf.readUInt16LE(e) : buf.readUInt16BE(e);
    if (tag === 0x8769 || tag === 0x8825) {
      const v = readValue(buf, base, e, le);
      if (typeof v === 'number') pointers[tag] = base + v;
      continue;
    }
    const name = tags[tag];
    if (!name) continue;
    let v = readValue(buf, base, e, le);
    if (name.startsWith('XP')) v = decodeXP(v);
    if (v !== null && v !== undefined && v !== '') out[name] = v;
  }
  const next = ifdOff + 2 + n * 12;
  return { pointers, nextOff: next + 4 <= buf.length ? (le ? buf.readUInt32LE(next) : buf.readUInt32BE(next)) : 0 };
}

function parseTiff(tiff) {
  if (tiff.length < 8) return null;
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  const be = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!le && !be) return null;
  const magic = le ? tiff.readUInt16LE(2) : tiff.readUInt16BE(2);
  if (magic !== 42) return null;
  const ifd0 = le ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  const out = {};
  const r = readIFD(tiff, 0, ifd0, le, IFD0_TAGS, out);
  if (!r) return null;
  if (r.pointers[0x8769]) readIFD(tiff, 0, r.pointers[0x8769], le, EXIF_TAGS, out);
  if (r.pointers[0x8825]) {
    const gps = {};
    readIFD(tiff, 0, r.pointers[0x8825], le, GPS_TAGS, gps);
    const coords = gpsToDecimal(gps);
    if (coords) out.GPSPosition = coords;
    if (gps.GPSDateStamp) out.GPSDateStamp = gps.GPSDateStamp;
    if (gps.GPSAltitude != null) out.GPSAltitude = gps.GPSAltitude;
  }
  return Object.keys(out).length ? out : null;
}

function gpsToDecimal(gps) {
  const conv = (dms, ref, negRef) => {
    if (!Array.isArray(dms) || dms.length < 3) return null;
    const v = dms[0] + dms[1] / 60 + dms[2] / 3600;
    if (!Number.isFinite(v)) return null;
    return String(ref || '').toUpperCase() === negRef ? -v : v;
  };
  const lat = conv(gps.GPSLatitude, gps.GPSLatitudeRef, 'S');
  const lon = conv(gps.GPSLongitude, gps.GPSLongitudeRef, 'W');
  if (lat == null || lon == null) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (lat === 0 && lon === 0) return null;
  return { lat: round6(lat), lon: round6(lon) };
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

// EXIF lives in JPEG's APP1 segment; XMP sits in a second APP1.
function jpegSegments(buf) {
  const segs = [];
  let p = 2;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff) break;
    const marker = buf[p + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { p += 2; continue; }
    if (marker === 0xda || marker === 0xd9) break; // scan data starts
    const len = buf.readUInt16BE(p + 2);
    if (len < 2 || p + 2 + len > buf.length) break;
    segs.push({ marker, start: p, headerLen: len, body: buf.subarray(p + 4, p + 2 + len) });
    p += 2 + len;
  }
  return segs;
}

function parseJpeg(buf) {
  const out = { exif: null, xmp: null, hasIptc: false, segments: [] };
  for (const s of jpegSegments(buf)) {
    out.segments.push(s.marker);
    if (s.marker === 0xe1) {
      if (s.body.subarray(0, 6).toString('latin1') === 'Exif\0\0') {
        out.exif = out.exif || parseTiff(s.body.subarray(6));
      } else if (s.body.subarray(0, 28).toString('latin1').startsWith('http://ns.adobe.com/xap/1.0/')) {
        out.xmp = s.body.subarray(29).toString('utf8');
      }
    } else if (s.marker === 0xed) {
      out.hasIptc = true;
    }
  }
  return out;
}

function parsePng(buf) {
  const out = { text: {}, exif: null, xmp: null };
  let p = 8;
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.subarray(p + 4, p + 8).toString('latin1');
    const data = buf.subarray(p + 8, p + 8 + len);
    if (len > buf.length) break;
    try {
      if (type === 'tEXt') {
        const i = data.indexOf(0);
        if (i > 0) out.text[data.subarray(0, i).toString('latin1')] = data.subarray(i + 1).toString('latin1');
      } else if (type === 'iTXt') {
        const i = data.indexOf(0);
        const key = data.subarray(0, i).toString('latin1');
        const compressed = data[i + 1] === 1;
        let rest = data.subarray(i + 2);
        const j = rest.indexOf(0);
        const k = rest.indexOf(0, j + 1);
        let value = rest.subarray(k + 1);
        if (compressed) value = zlib.inflateSync(value);
        const s = value.toString('utf8');
        if (key === 'XML:com.adobe.xmp') out.xmp = s; else out.text[key] = s;
      } else if (type === 'zTXt') {
        const i = data.indexOf(0);
        const key = data.subarray(0, i).toString('latin1');
        out.text[key] = zlib.inflateSync(data.subarray(i + 2)).toString('latin1');
      } else if (type === 'eXIf') {
        out.exif = parseTiff(data);
      }
    } catch { /* a malformed chunk shouldn't sink the whole read */ }
    if (type === 'IEND') break;
    p += 12 + len;
  }
  return out;
}

function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'png';
  if (buf.length > 8 && (buf.subarray(0, 2).toString('latin1') === 'II' || buf.subarray(0, 2).toString('latin1') === 'MM')) return 'tiff';
  if (buf.length > 12 && buf.subarray(4, 12).toString('latin1') === 'ftypheic') return 'heic';
  if (buf.length > 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

// Format-agnostic entry point: returns { exif, xmp, text, kind } or null.
function extract(buf) {
  const kind = sniff(buf);
  if (!kind) return null;
  if (kind === 'jpeg') return Object.assign({ kind }, parseJpeg(buf));
  if (kind === 'png') return Object.assign({ kind }, parsePng(buf));
  if (kind === 'tiff') return { kind, exif: parseTiff(buf), xmp: null, text: {} };
  if (kind === 'heic' || kind === 'webp') {
    // Both can embed a full TIFF/EXIF block; find it without decoding the container.
    const i = buf.indexOf(Buffer.from('Exif\0\0', 'latin1'));
    return { kind, exif: i >= 0 ? parseTiff(buf.subarray(i + 6)) : null, xmp: null, text: {} };
  }
  return { kind, exif: null, xmp: null, text: {} };
}

// "2024:03:15 09:41:22" -> Date (EXIF's own format, no timezone)
function exifDate(s) {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return isNaN(d.getTime()) ? null : d;
}

// Does this segment describe the person rather than the picture?
//
// APP1 holds EXIF and XMP, APP13 the Photoshop and IPTC block, COM a plain
// comment, and the rest of the APP range assorted maker notes: all of that
// goes. Two have to survive, because they describe how to render the pixels
// rather than who took them:
//
//   APP2 beginning "ICC_PROFILE" is the colour profile. Drop it and a
//   wide-gamut photo is reinterpreted as sRGB, which visibly shifts the
//   colour of every pixel in it.
//
//   APP14 beginning "Adobe" states which colour transform the scan data
//   uses. Drop it from a CMYK or YCCK file and a decoder has to guess,
//   which usually comes out inverted.
//
// An APP2 that is not a profile (Flashpix, multi-picture) is metadata and
// goes with the rest. APP0 is the JFIF header and is structural, so it never
// reaches the comparisons below.
function isMetadataSegment(marker, body) {
  if (marker === 0xe2) return body.subarray(0, 12).toString('latin1') !== 'ICC_PROFILE\0';
  if (marker === 0xee) return body.subarray(0, 5).toString('latin1') !== 'Adobe';
  if (marker === 0xfe) return true;
  return marker >= 0xe1 && marker <= 0xef;
}

// Rebuild a JPEG without its metadata segments, keeping the image data and
// the colour information byte for byte. Used by the scrubber. Walks the
// segment chain to the start-of-scan marker, after which everything left is
// compressed picture and is copied wholesale.
function stripJpeg(buf) {
  const keep = [buf.subarray(0, 2)];
  let p = 2;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff) break;
    const marker = buf[p + 1];
    if (marker === 0xda) { keep.push(buf.subarray(p)); return Buffer.concat(keep); }
    if (marker === 0xd9) break;
    const len = buf.readUInt16BE(p + 2);
    if (len < 2 || p + 2 + len > buf.length) break;
    const body = buf.subarray(p + 4, p + 2 + len);
    if (!isMetadataSegment(marker, body)) keep.push(buf.subarray(p, p + 2 + len));
    p += 2 + len;
  }
  return Buffer.concat(keep);
}

// The same for PNG, which keeps its metadata in named chunks. The text
// chunks hold anything the writing software cared to record, eXIf is a whole
// TIFF block, and tIME is the last-modified stamp. iCCP is the colour
// profile and stays, for the reason APP2 does above.
const PNG_METADATA_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME']);

function stripPng(buf) {
  const out = [buf.subarray(0, 8)];
  let p = 8;
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.subarray(p + 4, p + 8).toString('latin1');
    if (!PNG_METADATA_CHUNKS.has(type)) out.push(buf.subarray(p, p + 12 + len));
    if (type === 'IEND') break;
    p += 12 + len;
  }
  return Buffer.concat(out);
}

module.exports = { extract, parseTiff, exifDate, sniff, stripJpeg, stripPng };
