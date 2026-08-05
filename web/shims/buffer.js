'use strict';
// Node's Buffer, rebuilt on Uint8Array, for running lib/ in a browser.
//
// Only the surface lib/ actually uses is here. The point is not a general
// Buffer: it is that every parser keeps working untouched, so there is one
// copy of the parsing code rather than a Node one and a web one that drift.
//
// Two details matter more than the rest, because getting either wrong is
// silent and produces a plausible-looking wrong answer:
//
// 1. `slice` shares memory. Uint8Array's slice copies, Node's Buffer.slice
//    does not. Aliased to subarray here so the semantics match.
// 2. latin1 is a straight byte to U+00XX mapping and TextDecoder cannot do
//    it. TextDecoder('latin1') and TextDecoder('iso-8859-1') are both aliases
//    for windows-1252, which remaps 0x80-0x9F to typographic characters. pdf.js
//    reads the whole file as latin1 and then does offset arithmetic on the
//    resulting string, so a single remapped byte slides every offset after it.

const te = new TextEncoder();
const td = new TextDecoder('utf-8');

// String.fromCharCode.apply blows the stack on a big array, and these run
// over whole files.
const CHUNK = 8192;

function latin1Decode(u8) {
  let out = '';
  for (let i = 0; i < u8.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + CHUNK, u8.length)));
  }
  return out;
}

function ucs2Decode(u8) {
  const n = u8.length >> 1;
  let out = '';
  for (let i = 0; i < n; i += CHUNK) {
    const end = Math.min(i + CHUNK, n);
    const codes = new Array(end - i);
    for (let j = i; j < end; j++) codes[j - i] = u8[j * 2] | (u8[j * 2 + 1] << 8);
    out += String.fromCharCode.apply(null, codes);
  }
  return out;
}

const HEX = '0123456789abcdef';

function hexDecode(u8) {
  let out = '';
  for (let i = 0; i < u8.length; i++) out += HEX[u8[i] >> 4] + HEX[u8[i] & 15];
  return out;
}

function norm(enc) {
  const e = String(enc || 'utf8').toLowerCase();
  if (e === 'utf-8' || e === 'utf8') return 'utf8';
  if (e === 'latin1' || e === 'binary' || e === 'ascii') return 'latin1';
  if (e === 'ucs2' || e === 'ucs-2' || e === 'utf16le' || e === 'utf-16le') return 'ucs2';
  if (e === 'hex') return 'hex';
  return 'utf8';
}

function encode(str, enc) {
  const s = String(str);
  switch (norm(enc)) {
    case 'latin1': {
      const out = new Uint8Array(s.length);
      // Node truncates rather than replacing, so a stray wide character
      // keeps the length of the buffer in step with the length of the string.
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
      return out;
    }
    case 'ucs2': {
      const out = new Uint8Array(s.length * 2);
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        out[i * 2] = c & 0xff;
        out[i * 2 + 1] = c >> 8;
      }
      return out;
    }
    case 'hex': {
      const clean = s.replace(/[^0-9a-fA-F]/g, '');
      const n = clean.length >> 1;
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
      return out;
    }
    default:
      return te.encode(s);
  }
}

// A needle for indexOf can be a byte, a string or another buffer.
function needleBytes(value, enc) {
  if (typeof value === 'number') return new Uint8Array([value & 0xff]);
  if (typeof value === 'string') return encode(value, enc);
  return value;
}

function findSeq(hay, needle, from, backwards) {
  const n = needle.length;
  if (n === 0) return backwards ? hay.length : 0;
  if (n > hay.length) return -1;
  const last = hay.length - n;
  let start = from == null ? (backwards ? last : 0) : from | 0;
  if (start < 0) start = Math.max(0, hay.length + start);
  if (backwards) {
    for (let i = Math.min(start, last); i >= 0; i--) {
      let k = 0;
      while (k < n && hay[i + k] === needle[k]) k++;
      if (k === n) return i;
    }
    return -1;
  }
  for (let i = start; i <= last; i++) {
    let k = 0;
    while (k < n && hay[i + k] === needle[k]) k++;
    if (k === n) return i;
  }
  return -1;
}

class Buf extends Uint8Array {
  toString(enc, start, end) {
    const v = (start != null || end != null)
      ? Uint8Array.prototype.subarray.call(this, start || 0, end == null ? this.length : end)
      : this;
    switch (norm(enc)) {
      case 'latin1': return latin1Decode(v);
      case 'ucs2': return ucs2Decode(v);
      case 'hex': return hexDecode(v);
      default: return td.decode(v);
    }
  }

  // Node's Buffer.slice is a view, not a copy. Several parsers slice a
  // container and read through the result expecting to see the same bytes.
  slice(start, end) {
    return this.subarray(start, end);
  }

  equals(other) {
    if (!other || other.length !== this.length) return false;
    for (let i = 0; i < this.length; i++) if (this[i] !== other[i]) return false;
    return true;
  }

  indexOf(value, byteOffset, enc) {
    return findSeq(this, needleBytes(value, enc), byteOffset, false);
  }

  lastIndexOf(value, byteOffset, enc) {
    return findSeq(this, needleBytes(value, enc), byteOffset, true);
  }

  includes(value, byteOffset, enc) {
    return this.indexOf(value, byteOffset, enc) !== -1;
  }

  swap16() {
    for (let i = 0; i + 1 < this.length; i += 2) {
      const t = this[i];
      this[i] = this[i + 1];
      this[i + 1] = t;
    }
    return this;
  }

  // Reads. A DataView over the same memory keeps the offset arithmetic in
  // one place and gets the BigInt and float cases for free.
  get _dv() {
    // Cached per instance: parsers read thousands of fields out of one buffer.
    const dv = new DataView(this.buffer, this.byteOffset, this.byteLength);
    Object.defineProperty(this, '_dv', { value: dv, writable: false });
    return dv;
  }

  readUInt8(o = 0) { return this._dv.getUint8(o); }
  readUInt16LE(o = 0) { return this._dv.getUint16(o, true); }
  readUInt16BE(o = 0) { return this._dv.getUint16(o, false); }
  readUInt32LE(o = 0) { return this._dv.getUint32(o, true); }
  readUInt32BE(o = 0) { return this._dv.getUint32(o, false); }
  readInt8(o = 0) { return this._dv.getInt8(o); }
  readInt16LE(o = 0) { return this._dv.getInt16(o, true); }
  readInt16BE(o = 0) { return this._dv.getInt16(o, false); }
  readInt32LE(o = 0) { return this._dv.getInt32(o, true); }
  readInt32BE(o = 0) { return this._dv.getInt32(o, false); }
  readBigUInt64LE(o = 0) { return this._dv.getBigUint64(o, true); }
  readBigUInt64BE(o = 0) { return this._dv.getBigUint64(o, false); }
  readBigInt64LE(o = 0) { return this._dv.getBigInt64(o, true); }
  readDoubleLE(o = 0) { return this._dv.getFloat64(o, true); }
  readFloatLE(o = 0) { return this._dv.getFloat32(o, true); }

  writeUInt8(v, o = 0) { this._dv.setUint8(o, v); return o + 1; }
  writeUInt16LE(v, o = 0) { this._dv.setUint16(o, v, true); return o + 2; }
  writeUInt32LE(v, o = 0) { this._dv.setUint32(o, v >>> 0, true); return o + 4; }
  writeUInt32BE(v, o = 0) { this._dv.setUint32(o, v >>> 0, false); return o + 4; }

  copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
    const src = Uint8Array.prototype.subarray.call(this, sourceStart, sourceEnd);
    target.set(src, targetStart);
    return src.length;
  }
}

// subarray on a subclass already returns the subclass, but it goes through
// the species constructor, which is called with (buffer, byteOffset, length).
// Buffer.from's own dispatch must not intercept that.
function wrap(u8) {
  return new Buf(u8.buffer, u8.byteOffset, u8.byteLength);
}

const Buffer = {
  from(value, encOrOffset, length) {
    if (typeof value === 'string') return wrap(encode(value, encOrOffset));
    if (value instanceof ArrayBuffer) {
      const off = encOrOffset || 0;
      const len = length == null ? value.byteLength - off : length;
      return new Buf(value, off, len);
    }
    if (ArrayBuffer.isView(value)) {
      // Node copies here. Several callers rely on that: scrub builds a new
      // part from a slice of the original and then edits it.
      const src = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const out = new Buf(src.length);
      out.set(src);
      return out;
    }
    if (Array.isArray(value)) {
      const out = new Buf(value.length);
      for (let i = 0; i < value.length; i++) out[i] = value[i] & 0xff;
      return out;
    }
    throw new TypeError('Buffer.from: unsupported input');
  },

  alloc(size, fill) {
    const b = new Buf(Math.max(0, size | 0));
    if (fill) b.fill(typeof fill === 'string' ? fill.charCodeAt(0) : fill);
    return b;
  },

  allocUnsafe(size) {
    return new Buf(Math.max(0, size | 0));
  },

  concat(list, total) {
    let n = total;
    if (n == null) {
      n = 0;
      for (const b of list) n += b.length;
    }
    const out = new Buf(n);
    let at = 0;
    for (const b of list) {
      if (at >= n) break;
      const take = Math.min(b.length, n - at);
      out.set(Uint8Array.prototype.subarray.call(b, 0, take), at);
      at += take;
    }
    return out;
  },

  isBuffer(v) {
    return v instanceof Buf;
  },

  byteLength(value, enc) {
    if (typeof value === 'string') return encode(value, enc).length;
    return value.length;
  },
};

module.exports = { Buffer, Buf };
