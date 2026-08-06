'use strict';
// Checks the browser build against the Node build.
//
// The shims exist so that lib/ can run unchanged in a browser. That is only
// worth anything if the browser build gives the same answer, so this holds
// the two side by side: Node's own Buffer, zlib and crypto against the
// hand-written ones, and then the whole report, field for field, over real
// documents.
//
//   node tools/selftest-web.js                 unit checks only
//   node tools/selftest-web.js <path>...       also diff reports over files
//   node tools/selftest-web.js --dir <dir>     also diff over a whole folder
//   node tools/selftest-web.js --list <file>   paths from a file, one per line
//
// Prefer --list over a glob: half the interesting documents on a Mac live
// under a folder with a space in its name, and the shell quietly splits
// those into two arguments that both fail to open.
//
// A file that cannot be read is skipped and counted, not failed: under
// iCloud's "Optimize Mac Storage" any file can be evicted, and that is not
// this test's business.

const fs = require('fs');
const path = require('path');
const realZlib = require('zlib');
const realCrypto = require('crypto');

const { Buffer: ShimBuffer } = require('../web/shims/buffer.js');
const shimZlib = require('../web/shims/zlib.js');
const shimCrypto = require('../web/shims/crypto.js');
const shimPath = require('../web/shims/path.js');

const BUNDLE = path.join(__dirname, '..', 'docs', 'metapeek.bundle.js');

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    const problem = fn();
    if (problem) {
      console.log(`  FAIL ${name}: ${problem}`);
      failed++;
    } else {
      console.log(`  ok   ${name}`);
      passed++;
    }
  } catch (err) {
    console.log(`  FAIL ${name}: threw ${err.message}`);
    failed++;
  }
}

const bytes = (n, f) => Buffer.from(Array.from({ length: n }, (_, i) => f(i) & 0xff));

// ---------- the shims, against the real thing ----------

console.log('\nBuffer');

check('every byte survives a latin1 round trip', () => {
  // TextDecoder cannot do this: its "latin1" is windows-1252, which rewrites
  // 0x80-0x9F. pdf.js reads a whole file as latin1 and then does offset
  // arithmetic on the string, so one remapped byte moves every later offset.
  const all = bytes(256, (i) => i);
  const mine = ShimBuffer.from([...all]);
  if (mine.toString('latin1') !== all.toString('latin1')) return 'decode differs';
  const back = ShimBuffer.from(all.toString('latin1'), 'latin1');
  if (Buffer.compare(Buffer.from([...back]), all) !== 0) return 'encode differs';
  return null;
});

check('encodings agree with Node', () => {
  const sample = Buffer.concat([bytes(256, (i) => i), Buffer.from('héllo wörld ✓', 'utf8')]);
  const mine = ShimBuffer.from([...sample]);
  for (const enc of ['latin1', 'utf8', 'ucs2', 'hex']) {
    if (mine.toString(enc) !== sample.toString(enc)) return `${enc} differs`;
  }
  return mine.toString('latin1', 5, 30) === sample.toString('latin1', 5, 30) ? null : 'ranged read differs';
});

check('numeric reads agree with Node', () => {
  const sample = bytes(64, (i) => i * 37 + 11);
  const mine = ShimBuffer.from([...sample]);
  const fns = ['readUInt16LE', 'readUInt16BE', 'readUInt32LE', 'readUInt32BE',
    'readInt16LE', 'readInt32LE', 'readInt32BE', 'readDoubleLE'];
  for (const f of fns) {
    for (let o = 0; o < 8; o++) if (mine[f](o) !== sample[f](o)) return `${f} at ${o}`;
  }
  if (mine.readBigUInt64LE(0) !== sample.readBigUInt64LE(0)) return 'readBigUInt64LE';
  if (mine.readBigInt64LE(8) !== sample.readBigInt64LE(8)) return 'readBigInt64LE';
  return null;
});

check('slice is a view, as Node\'s Buffer is and Uint8Array is not', () => {
  const mine = ShimBuffer.from([1, 2, 3, 4]);
  mine.slice(0, 2)[0] = 99;
  return mine[0] === 99 ? null : 'slice copied instead of aliasing';
});

check('searching finds bytes, strings and buffers', () => {
  const sample = Buffer.from('...Exif\0\0 and then some more text');
  const mine = ShimBuffer.from([...sample]);
  if (mine.indexOf(ShimBuffer.from('Exif\0\0', 'latin1')) !== sample.indexOf(Buffer.from('Exif\0\0', 'latin1'))) return 'buffer needle';
  if (mine.indexOf(0x45) !== sample.indexOf(0x45)) return 'byte needle';
  if (mine.lastIndexOf(0x74) !== sample.lastIndexOf(0x74)) return 'lastIndexOf';
  if (mine.includes(0x00) !== sample.includes(0x00)) return 'includes';
  return null;
});

console.log('\nSHA-256');

check('matches Node at every length around the padding boundary', () => {
  // The padding rule changes at 55, 56 and 64 bytes, which is where a
  // hand-written implementation goes wrong if it goes wrong at all.
  for (let n = 0; n < 200; n++) {
    const b = bytes(n, (i) => i * 31);
    const mine = shimCrypto.createHash('sha256').update(ShimBuffer.from([...b])).digest('hex');
    if (mine !== realCrypto.createHash('sha256').update(b).digest('hex')) return `length ${n}`;
  }
  return null;
});

check('matches Node on a megabyte', () => {
  const b = realCrypto.randomBytes(1024 * 1024);
  const mine = shimCrypto.createHash('sha256').update(ShimBuffer.from([...b])).digest('hex');
  return mine === realCrypto.createHash('sha256').update(b).digest('hex') ? null : 'digest differs';
});

check('a run of updates equals one big one', () => {
  const parts = [Buffer.from('hello '), realCrypto.randomBytes(9999), Buffer.from('!')];
  const h = shimCrypto.createHash('sha256');
  parts.forEach((p) => h.update(ShimBuffer.from([...p])));
  return h.digest('hex') === realCrypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex')
    ? null : 'chunked digest differs';
});

console.log('\nDEFLATE');

const samples = {
  empty: Buffer.alloc(0),
  single: Buffer.from('a'),
  'a long run': Buffer.alloc(70000, 0x41),
  'office xml': Buffer.from(`<?xml version="1.0"?><w:document><w:body>${'<w:p><w:r><w:t>hello</w:t></w:r></w:p>'.repeat(3000)}</w:body></w:document>`),
  incompressible: realCrypto.randomBytes(200000),
  'overlapping matches': Buffer.concat([Buffer.from('abcabcabcabc'), Buffer.alloc(5000, 0x5a), Buffer.from('abcabcabcabc')]),
};

check('reads what Node writes, at every level', () => {
  for (const [name, v] of Object.entries(samples)) {
    for (const level of [0, 1, 6, 9]) {
      const packed = realZlib.deflateRawSync(v, { level });
      const out = shimZlib.inflateRawSync(ShimBuffer.from([...packed]));
      if (Buffer.compare(Buffer.from([...out]), v) !== 0) return `${name} at level ${level}`;
    }
    const wrapped = realZlib.deflateSync(v);
    const out = shimZlib.inflateSync(ShimBuffer.from([...wrapped]));
    if (Buffer.compare(Buffer.from([...out]), v) !== 0) return `${name}, zlib wrapper`;
  }
  return null;
});

check('Node reads what it writes', () => {
  for (const [name, v] of Object.entries(samples)) {
    const raw = shimZlib.deflateRawSync(ShimBuffer.from([...v]));
    if (Buffer.compare(realZlib.inflateRawSync(Buffer.from([...raw])), v) !== 0) return `${name}, raw`;
    const wrapped = shimZlib.deflateSync(ShimBuffer.from([...v]));
    if (Buffer.compare(realZlib.inflateSync(Buffer.from([...wrapped])), v) !== 0) return `${name}, zlib wrapper`;
  }
  return null;
});

check('it round-trips through itself', () => {
  for (const [name, v] of Object.entries(samples)) {
    const back = shimZlib.inflateRawSync(shimZlib.deflateRawSync(ShimBuffer.from([...v])));
    if (Buffer.compare(Buffer.from([...back]), v) !== 0) return name;
  }
  return null;
});

check('it actually compresses', () => {
  const v = samples['office xml'];
  const packed = shimZlib.deflateRawSync(ShimBuffer.from([...v]));
  // Fixed Huffman, so it will not match level 9, but anything worse than a
  // tenth of the original on repetitive XML means the matcher is not working.
  return packed.length < v.length / 10 ? null : `only got to ${packed.length} of ${v.length}`;
});

check('a stream that is not deflate is refused, not guessed at', () => {
  try {
    shimZlib.inflateSync(ShimBuffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    return 'accepted a non-zlib stream';
  } catch {
    return null;
  }
});

console.log('\npath');

check('extname matches Node', () => {
  for (const p of ['a.docx', 'a.b.PDF', 'noext', '.gitignore', 'dir/file.txt', '', 'trailing.']) {
    if (shimPath.extname(p) !== path.posix.extname(p)) return `extname(${JSON.stringify(p)})`;
    if (shimPath.basename(p) !== path.posix.basename(p)) return `basename(${JSON.stringify(p)})`;
  }
  return null;
});

// ---------- the whole report, over real documents ----------

function collectFiles(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--list') {
      const listed = fs.readFileSync(args[++i], 'utf8').split('\n').map((s) => s.trim());
      for (const p of listed) if (p) out.push(p);
    } else if (args[i] === '--dir') {
      const dir = args[++i];
      const walk = (d, depth) => {
        if (depth > 4) return;
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) walk(full, depth + 1);
          else if (e.isFile()) out.push(full);
        }
      };
      walk(dir, 0);
    } else if (!args[i].startsWith('--')) {
      out.push(args[i]);
    }
  }
  return out;
}

const files = collectFiles(process.argv.slice(2));

if (files.length) {
  if (!fs.existsSync(BUNDLE)) {
    console.log('\nNo bundle to compare against. Run: npm run bundle');
    failed++;
  } else {
    const nodeAnalyze = require('../lib/analyze.js').analyze;
    const webAnalyze = require(BUNDLE).analyze;
    const webBuffer = require(BUNDLE).Buffer;

    console.log(`\nReports over ${files.length} real files`);
    let same = 0;
    let skipped = 0;
    const differs = [];

    for (const file of files) {
      let buf;
      try {
        buf = fs.readFileSync(file);
      } catch {
        skipped++;
        continue;
      }
      const meta = { name: path.basename(file) };
      let a;
      let b;
      try {
        a = JSON.stringify(nodeAnalyze(buf, meta));
      } catch (err) {
        differs.push(`${path.basename(file)}: the Node build threw (${err.message})`);
        continue;
      }
      // Buffer.from copies whatever view it is handed, so the web build gets
      // its own bytes and cannot be quietly reading Node's Buffer. Spreading
      // the buffer first was doing the same job the expensive way: it built a
      // JavaScript array with one number per byte, which for a large file
      // needs gigabytes and, past about 134 million bytes, is longer than an
      // array is allowed to be. A 134 MB PDF killed the run here while both
      // builds read it perfectly well on their own.
      try {
        b = JSON.stringify(webAnalyze(webBuffer.from(buf), meta));
      } catch (err) {
        differs.push(`${path.basename(file)}: the web build threw (${err.message})`);
        continue;
      }
      if (a === b) same++;
      else differs.push(`${path.basename(file)}: ${firstDifference(JSON.parse(a), JSON.parse(b))}`);
    }

    console.log(`  ${same} identical, ${differs.length} different, ${skipped} unreadable`);
    for (const d of differs.slice(0, 20)) console.log(`  FAIL ${d}`);
    if (differs.length > 20) console.log(`  ... and ${differs.length - 20} more`);
    if (differs.length) failed += differs.length;
    else passed++;

    // Scrubbing is the one job that uses the compressor, so it needs its own
    // pass. The two builds cannot produce the same bytes — this deflate is
    // fixed-Huffman and Node's is dynamic — so the test is that the cleaned
    // copy says the same things, not that it is the same file.
    console.log('\nCleaned copies');
    const nodeScrub = require('../lib/scrub.js').scrub;
    const webScrub = require(BUNDLE).scrub;
    let cleaned = 0;
    let original = 0;
    let grown = 0;
    const scrubProblems = [];

    for (const file of files) {
      if (!/\.(docx|docm|dotx|xlsx|pptx|odt|ods|odp)$/i.test(file)) continue;
      let buf;
      try { buf = fs.readFileSync(file); } catch { continue; }

      let w;
      let n;
      try {
        w = webScrub(webBuffer.from(buf));
        n = nodeScrub(buf);
      } catch (err) {
        scrubProblems.push(`${path.basename(file)}: scrub threw (${err.message})`);
        continue;
      }
      if (w.ok !== n.ok) {
        scrubProblems.push(`${path.basename(file)}: one build cleaned it and the other did not`);
        continue;
      }
      if (!w.ok) continue;

      if (JSON.stringify(w.changes) !== JSON.stringify(n.changes)) {
        scrubProblems.push(`${path.basename(file)}: the two builds removed different things`);
        continue;
      }
      // Re-read the cleaned copy with the Node parser. Size and hash are
      // expected to move; anything else means the compressor damaged it.
      const ra = nodeAnalyze(Buffer.from([...w.data]), { name: path.basename(file) });
      const rb = nodeAnalyze(Buffer.from([...n.data]), { name: path.basename(file) });
      for (const r of [ra, rb]) { r.file.size = 0; r.file.sha256 = ''; }
      const d = firstDifference(JSON.parse(JSON.stringify(ra)), JSON.parse(JSON.stringify(rb)));
      if (d) {
        scrubProblems.push(`${path.basename(file)}: ${d}`);
        continue;
      }
      if (ra.errors.length) {
        scrubProblems.push(`${path.basename(file)}: the cleaned copy will not parse (${ra.errors[0]})`);
        continue;
      }
      cleaned++;
      original += n.data.length;
      grown += w.data.length;
    }

    if (cleaned) {
      const over = ((grown / original) * 100 - 100).toFixed(1);
      console.log(`  ${cleaned} cleaned and re-read identically, ${over}% larger than Node's copies`);
    }
    for (const p of scrubProblems.slice(0, 10)) console.log(`  FAIL ${p}`);
    if (scrubProblems.length) failed += scrubProblems.length;
    else if (cleaned) passed++;
  }
}

// Point at the field that differs rather than dumping two whole reports.
function firstDifference(a, b, at = '') {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return `${at || 'value'} is ${JSON.stringify(a)} in Node and ${JSON.stringify(b)} in the browser`;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${at} is an array in one build and not the other`;
  if (Array.isArray(a) && a.length !== b.length) return `${at} has ${a.length} entries in Node and ${b.length} in the browser`;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const d = firstDifference(a[k], b[k], at ? `${at}.${k}` : k);
    if (d) return d;
  }
  return null;
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
