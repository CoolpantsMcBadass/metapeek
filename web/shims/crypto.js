'use strict';
// SHA-256, synchronously, so lib/analyze.js can keep hashing the file inline.
//
// The browser has crypto.subtle.digest, but it only comes back as a promise,
// and making the hash async would mean making analyze() async, which would
// mean making every parser async. One page of arithmetic is the cheaper
// price. This is FIPS 180-4, and it is checked against Node's own digest in
// tools/selftest-web.js.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

class Sha256 {
  constructor() {
    this.h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    this.w = new Uint32Array(64);
    this.block = new Uint8Array(64);
    this.used = 0;      // bytes sitting in the partial block
    this.length = 0;    // total bytes seen
  }

  update(data) {
    const bytes = typeof data === 'string'
      ? new TextEncoder().encode(data)
      : new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength != null ? data.byteLength : data.length);
    this.length += bytes.length;
    let at = 0;

    // Top up a partial block first.
    if (this.used) {
      const need = Math.min(64 - this.used, bytes.length);
      this.block.set(bytes.subarray(0, need), this.used);
      this.used += need;
      at = need;
      if (this.used === 64) {
        this.compress(this.block, 0);
        this.used = 0;
      }
    }
    // Then straight from the input, without copying.
    for (; at + 64 <= bytes.length; at += 64) this.compress(bytes, at);
    if (at < bytes.length) {
      this.block.set(bytes.subarray(at), 0);
      this.used = bytes.length - at;
    }
    return this;
  }

  compress(buf, off) {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const o = off + i * 4;
      w[i] = (buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3];
    }
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15];
      const b = w[i - 2];
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let [a, b, c, d, e, f, g, h] = this.h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e;
      e = (d + t1) | 0;
      d = c; c = b; b = a;
      a = (t1 + t2) | 0;
    }
    const H = this.h;
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }

  digest(enc) {
    // 0x80, then zeroes, then the length in bits as a 64-bit big-endian
    // number. The length has to be taken before the padding is added.
    const bits = this.length * 8;
    const pad = new Uint8Array(this.used < 56 ? 64 - this.used : 128 - this.used);
    pad[0] = 0x80;
    // Bit counts above 2^53 cannot be represented exactly, and a file that
    // large cannot be held in memory anyway, so the high word is written
    // from the float and the low word from the exact remainder.
    const hi = Math.floor(bits / 0x100000000);
    const lo = bits >>> 0;
    const n = pad.length;
    pad[n - 8] = (hi >>> 24) & 0xff; pad[n - 7] = (hi >>> 16) & 0xff;
    pad[n - 6] = (hi >>> 8) & 0xff;  pad[n - 5] = hi & 0xff;
    pad[n - 4] = (lo >>> 24) & 0xff; pad[n - 3] = (lo >>> 16) & 0xff;
    pad[n - 2] = (lo >>> 8) & 0xff;  pad[n - 1] = lo & 0xff;

    const tail = new Uint8Array(this.used + pad.length);
    tail.set(this.block.subarray(0, this.used), 0);
    tail.set(pad, this.used);
    for (let at = 0; at < tail.length; at += 64) this.compress(tail, at);

    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[i * 4] = (this.h[i] >>> 24) & 0xff;
      out[i * 4 + 1] = (this.h[i] >>> 16) & 0xff;
      out[i * 4 + 2] = (this.h[i] >>> 8) & 0xff;
      out[i * 4 + 3] = this.h[i] & 0xff;
    }
    if (enc === 'hex') {
      let s = '';
      for (let i = 0; i < 32; i++) s += out[i].toString(16).padStart(2, '0');
      return s;
    }
    return out;
  }
}

function createHash(algorithm) {
  const a = String(algorithm).toLowerCase().replace('-', '');
  if (a !== 'sha256') throw new Error(`Only sha256 is available in the browser build, not ${algorithm}`);
  return new Sha256();
}

module.exports = { createHash };
