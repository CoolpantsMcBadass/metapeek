'use strict';
// DEFLATE (RFC 1951) and its zlib wrapper (RFC 1950), synchronously.
//
// The browser ships DecompressionStream, which does all of this in native
// code, and it is useless here: it is asynchronous. Every parser in lib/
// reads compressed parts inline, so an async decompressor would turn
// analyze() async and every function above it with it. This is the smaller
// change, and it keeps the one-copy-of-the-parsers rule.
//
// Checked against Node's own zlib in tools/selftest-web.js, in both
// directions and on real documents.

const { Buffer } = require('./buffer.js');

// ---------- reading bits ----------

// DEFLATE packs bits least-significant first within each byte, but Huffman
// codes are numbered most-significant first. That mismatch is the source of
// most bugs in hand-written inflaters, and it is why the code tables below
// are built from bit-reversed codes.
class BitReader {
  constructor(data) {
    this.data = data;
    this.pos = 0;
    this.buf = 0;
    this.cnt = 0;
  }

  need(n) {
    while (this.cnt < n) {
      if (this.pos >= this.data.length) {
        // Let the caller finish the symbol it is part-way through. A
        // truncated stream is common in damaged files and should surface as
        // "could not read", not as a hang.
        if (this.cnt === 0 && this.pos > this.data.length + 4) throw new Error('unexpected end of deflate stream');
        this.buf |= 0 << this.cnt;
        this.cnt += 8;
        this.pos++;
        continue;
      }
      this.buf |= this.data[this.pos++] << this.cnt;
      this.cnt += 8;
    }
  }

  bits(n) {
    if (n === 0) return 0;
    this.need(n);
    const v = this.buf & ((1 << n) - 1);
    this.buf >>>= n;
    this.cnt -= n;
    return v;
  }

  align() {
    const drop = this.cnt & 7;
    this.buf >>>= drop;
    this.cnt -= drop;
  }
}

// ---------- Huffman ----------

// A flat lookup table indexed by the next `maxLen` bits of the stream. Each
// entry holds the code length in the high bits and the symbol in the low
// ones, so decoding a symbol is one peek and one shift.
function buildTable(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  if (maxLen === 0) return null;

  const counts = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l) counts[l]++;

  // Canonical codes: shortest lengths first, ascending within a length.
  const next = new Int32Array(maxLen + 2);
  let code = 0;
  for (let len = 1; len <= maxLen; len++) {
    code = (code + counts[len - 1]) << 1;
    next[len] = code;
  }

  const size = 1 << maxLen;
  const table = new Int32Array(size).fill(-1);
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym];
    if (!len) continue;
    const c = next[len]++;
    // Reverse the code's bits, because that is the order they arrive in.
    let rev = 0;
    for (let i = 0; i < len; i++) rev |= ((c >> (len - 1 - i)) & 1) << i;
    const entry = (len << 16) | sym;
    for (let i = rev; i < size; i += 1 << len) table[i] = entry;
  }
  return { table, maxLen };
}

function decodeSymbol(br, tree) {
  br.need(tree.maxLen);
  const entry = tree.table[br.buf & ((1 << tree.maxLen) - 1)];
  if (entry === -1) throw new Error('invalid Huffman code');
  const len = entry >>> 16;
  br.buf >>>= len;
  br.cnt -= len;
  return entry & 0xffff;
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

let FIXED_LIT = null;
let FIXED_DIST = null;

function fixedTrees() {
  if (!FIXED_LIT) {
    const lit = new Uint8Array(288);
    lit.fill(8, 0, 144);
    lit.fill(9, 144, 256);
    lit.fill(7, 256, 280);
    lit.fill(8, 280, 288);
    FIXED_LIT = buildTable(lit);
    FIXED_DIST = buildTable(new Uint8Array(30).fill(5));
  }
  return [FIXED_LIT, FIXED_DIST];
}

// A growable output that doubles rather than concatenating, because the
// uncompressed size is not known ahead of time and back-references have to
// be able to read what has already been written.
class Out {
  // `max` is Node's maxOutputLength, and it is checked here because room() is
  // the one place every write path passes through. A zip entry can claim any
  // uncompressed size it likes, so the only honest place to stop a stream that
  // expands without end is while it is expanding.
  constructor(hint, max) {
    this.max = max || Infinity;
    this.buf = new Uint8Array(Math.min(Math.max(1024, hint | 0), this.max === Infinity ? Infinity : this.max));
    this.len = 0;
  }

  room(n) {
    if (this.len + n > this.max) {
      throw new Error(`Cannot create a Buffer longer than ${this.max} bytes`);
    }
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(Math.min(size, this.max === Infinity ? size : this.max));
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  byte(b) {
    this.room(1);
    this.buf[this.len++] = b;
  }

  // A match may overlap the position it is being written to; copying one
  // byte at a time is what makes run-length encoding work here.
  match(dist, length) {
    if (dist > this.len) throw new Error('deflate back-reference before the start of the stream');
    this.room(length);
    let from = this.len - dist;
    for (let i = 0; i < length; i++) this.buf[this.len++] = this.buf[from++];
  }

  raw(src) {
    this.room(src.length);
    this.buf.set(src, this.len);
    this.len += src.length;
  }
}

function inflateRaw(data, hint, max) {
  const br = new BitReader(data);
  const out = new Out(hint || data.length * 4, max);

  for (;;) {
    const final = br.bits(1);
    const type = br.bits(2);

    if (type === 0) {
      br.align();
      const len = br.bits(16);
      br.bits(16); // one's complement of len, not worth failing over
      const start = br.pos;
      out.raw(data.subarray(start, start + len));
      br.pos = start + len;
      br.buf = 0;
      br.cnt = 0;
    } else if (type === 1 || type === 2) {
      let lit;
      let dist;
      if (type === 1) {
        [lit, dist] = fixedTrees();
      } else {
        const hlit = br.bits(5) + 257;
        const hdist = br.bits(5) + 1;
        const hclen = br.bits(4) + 4;
        const clen = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) clen[CLEN_ORDER[i]] = br.bits(3);
        const clTree = buildTable(clen);
        if (!clTree) throw new Error('empty code-length table');

        const lengths = new Uint8Array(hlit + hdist);
        for (let i = 0; i < lengths.length;) {
          const sym = decodeSymbol(br, clTree);
          if (sym < 16) {
            lengths[i++] = sym;
          } else if (sym === 16) {
            if (i === 0) throw new Error('repeat with no previous length');
            const prev = lengths[i - 1];
            let n = 3 + br.bits(2);
            while (n-- && i < lengths.length) lengths[i++] = prev;
          } else if (sym === 17) {
            let n = 3 + br.bits(3);
            while (n-- && i < lengths.length) lengths[i++] = 0;
          } else {
            let n = 11 + br.bits(7);
            while (n-- && i < lengths.length) lengths[i++] = 0;
          }
        }
        lit = buildTable(lengths.subarray(0, hlit));
        dist = buildTable(lengths.subarray(hlit));
        if (!lit) throw new Error('empty literal table');
      }

      for (;;) {
        const sym = decodeSymbol(br, lit);
        if (sym === 256) break;
        if (sym < 256) {
          out.byte(sym);
        } else {
          const li = sym - 257;
          if (li >= LEN_BASE.length) throw new Error('invalid length code');
          const length = LEN_BASE[li] + br.bits(LEN_EXTRA[li]);
          if (!dist) throw new Error('length code with no distance table');
          const di = decodeSymbol(br, dist);
          if (di >= DIST_BASE.length) throw new Error('invalid distance code');
          out.match(DIST_BASE[di] + br.bits(DIST_EXTRA[di]), length);
        }
      }
    } else {
      throw new Error('invalid deflate block type');
    }

    if (final) break;
    if (br.pos > data.length + 4) throw new Error('unexpected end of deflate stream');
  }

  return Buffer.from(out.buf.subarray(0, out.len));
}

// ---------- writing ----------

class BitWriter {
  constructor() {
    this.buf = new Uint8Array(4096);
    this.len = 0;
    this.bit = 0;
    this.acc = 0;
  }

  room(n) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  bits(value, n) {
    this.acc |= (value & ((1 << n) - 1)) << this.bit;
    this.bit += n;
    while (this.bit >= 8) {
      this.room(1);
      this.buf[this.len++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.bit -= 8;
    }
  }

  // Huffman codes go out most-significant bit first, the reverse of
  // everything else in the format.
  code(value, n) {
    for (let i = n - 1; i >= 0; i--) this.bits((value >> i) & 1, 1);
  }

  finish() {
    if (this.bit) {
      this.room(1);
      this.buf[this.len++] = this.acc & 0xff;
      this.acc = 0;
      this.bit = 0;
    }
    return this.buf.subarray(0, this.len);
  }
}

// Fixed Huffman only. A dynamic tree would compress a few per cent better
// and cost twice the code; this is for writing a cleaned copy of a document,
// where the file just has to be small and, above all, correct.
function litCode(bw, sym) {
  if (sym < 144) bw.code(0x30 + sym, 8);
  else if (sym < 256) bw.code(0x190 + sym - 144, 9);
  else if (sym < 280) bw.code(sym - 256, 7);
  else bw.code(0xc0 + sym - 280, 8);
}

function lengthCode(n) {
  for (let i = LEN_BASE.length - 1; i >= 0; i--) {
    if (n >= LEN_BASE[i]) return i;
  }
  return 0;
}

function distCode(d) {
  for (let i = DIST_BASE.length - 1; i >= 0; i--) {
    if (d >= DIST_BASE[i]) return i;
  }
  return 0;
}

const MIN_MATCH = 3;
const MAX_MATCH = 258;
const WINDOW = 32768;
const HASH_BITS = 15;
const CHAIN_LIMIT = 128;

function deflateRaw(input) {
  const data = input instanceof Uint8Array ? input : Buffer.from(input);
  const bw = new BitWriter();
  bw.bits(1, 1); // final block
  bw.bits(1, 2); // fixed Huffman

  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  const hash = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & ((1 << HASH_BITS) - 1));

  let i = 0;
  while (i < data.length) {
    let bestLen = 0;
    let bestDist = 0;

    if (i + MIN_MATCH <= data.length) {
      const h = hash(i);
      let cand = head[h];
      let tries = 0;
      const limit = Math.max(0, i - WINDOW);
      const max = Math.min(MAX_MATCH, data.length - i);
      while (cand !== -1 && cand >= limit && tries++ < CHAIN_LIMIT) {
        // Check the byte that would extend the current best first: most
        // candidates fail there, and skipping them keeps the chain cheap.
        if (data[cand + bestLen] === data[i + bestLen]) {
          let len = 0;
          while (len < max && data[cand + len] === data[i + len]) len++;
          if (len > bestLen) {
            bestLen = len;
            bestDist = i - cand;
            if (len === max) break;
          }
        }
        cand = prev[cand];
      }
      // Thread this position in only after the chain has been walked, so the
      // walk never meets itself. Links always point backwards, which is what
      // makes the chain finite.
      prev[i] = head[h];
      head[h] = i;
    }

    if (bestLen >= MIN_MATCH) {
      const lc = lengthCode(bestLen);
      litCode(bw, 257 + lc);
      bw.bits(bestLen - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(bestDist);
      bw.code(dc, 5);
      bw.bits(bestDist - DIST_BASE[dc], DIST_EXTRA[dc]);
      // Every position inside the match still needs to be in the chain, or
      // later matches cannot reach back past it.
      for (let k = 1; k < bestLen; k++) {
        const at = i + k;
        if (at + MIN_MATCH <= data.length) {
          const h2 = hash(at);
          prev[at] = head[h2];
          head[h2] = at;
        }
      }
      i += bestLen;
    } else {
      litCode(bw, data[i]);
      i++;
    }
  }

  litCode(bw, 256); // end of block
  return Buffer.from(bw.finish());
}

// ---------- adler32, for the zlib wrapper ----------

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- the Node-shaped surface lib/ calls ----------

function inflateRawSync(buf, opts) {
  return inflateRaw(buf, 0, opts && opts.maxOutputLength);
}

function inflateSync(buf, opts) {
  if (buf.length < 2) throw new Error('not a zlib stream');
  const cmf = buf[0];
  const flg = buf[1];
  // A zlib header is a 2-byte big-endian value divisible by 31, with the low
  // nibble of the first byte naming the method. PNG and PDF both use it.
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) {
    throw new Error('not a zlib stream');
  }
  const start = (flg & 0x20) ? 6 : 2; // skip a preset dictionary id if present
  return inflateRaw(buf.subarray(start), 0, opts && opts.maxOutputLength);
}

function deflateRawSync(buf) {
  return deflateRaw(buf);
}

function deflateSync(buf) {
  const body = deflateRaw(buf);
  const out = Buffer.alloc(body.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  const sum = adler32(buf instanceof Uint8Array ? buf : Buffer.from(buf));
  out.writeUInt32BE(sum, body.length + 2);
  return out;
}

module.exports = {
  inflateRawSync, inflateSync, deflateRawSync, deflateSync, adler32,
  // zip.js prefers zlib.crc32 when it is there and falls back to its own.
  // There is no reason to provide it here; the fallback is already correct.
};
