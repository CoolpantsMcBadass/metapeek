'use strict';
// Writes a Compound File Binary container: the small filesystem that
// Word 97-2003, Excel 97-2003 and Outlook messages are stored in. Only
// enough of the format to build a fixture, but the parts it does write are
// the real thing: a mini stream for the small entries, a FAT and a mini FAT,
// and OLE property sets in the layout Office uses.
//
// It lives here rather than in the test file because it is a format writer
// in its own right, and the tests read better without it in the way.
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const FATSECT = 0xfffffffd;
const SECTOR = 512;
const MINI = 64;

// --- property sets ---

const FMTID_SUMMARY = Buffer.from('e0859ff2f94f6810ab9108002b27b3d9', 'hex');
const FMTID_DOCSUMMARY = Buffer.from('02d5cdd59c2e1b10939708002b2cf9ae', 'hex');

const filetime = (date) => (BigInt(date.getTime()) + 11644473600000n) * 10000n;
const duration = (minutes) => BigInt(minutes) * 600000000n;

// value: {type, value}. Returns the encoded bytes, padded to 4 bytes.
function encodeValue(v) {
  let body;
  switch (v.type) {
    case 2: body = Buffer.alloc(2); body.writeInt16LE(v.value); break;      // VT_I2
    case 3: body = Buffer.alloc(4); body.writeInt32LE(v.value); break;      // VT_I4
    case 30: {                                                              // VT_LPSTR
      const s = Buffer.from(`${v.value}\0`, 'latin1');
      body = Buffer.alloc(4 + s.length);
      body.writeUInt32LE(s.length, 0);
      s.copy(body, 4);
      break;
    }
    case 31: {                                                              // VT_LPWSTR
      const s = Buffer.from(`${v.value}\0`, 'ucs2');
      body = Buffer.alloc(4 + s.length);
      body.writeUInt32LE(s.length / 2, 0);
      s.copy(body, 4);
      break;
    }
    case 64: body = Buffer.alloc(8); body.writeBigUInt64LE(v.value); break; // VT_FILETIME
    default: throw new Error(`unhandled property type ${v.type}`);
  }
  const head = Buffer.alloc(4);
  head.writeUInt32LE(v.type);
  const out = Buffer.concat([head, body]);
  const pad = (4 - (out.length % 4)) % 4;
  return pad ? Buffer.concat([out, Buffer.alloc(pad)]) : out;
}

// props: Map of id -> {type, value}. Optional names: Map of id -> string,
// which becomes the dictionary that section 2 of DocumentSummaryInformation
// uses for user-defined properties.
function encodeSection(props) {
  const ids = [...props.keys()];
  const headerLen = 8 + ids.length * 8;
  const values = [];
  const offsets = [];
  let at = headerLen;
  for (const id of ids) {
    const enc = encodeValue(props.get(id));
    offsets.push(at);
    values.push(enc);
    at += enc.length;
  }
  const head = Buffer.alloc(headerLen);
  head.writeUInt32LE(at, 0);
  head.writeUInt32LE(ids.length, 4);
  ids.forEach((id, i) => {
    head.writeUInt32LE(id, 8 + i * 8);
    head.writeUInt32LE(offsets[i], 8 + i * 8 + 4);
  });
  return Buffer.concat([head, ...values]);
}

// A section whose property values are already encoded. Section 2 of
// DocumentSummaryInformation needs this: its property 0 is a dictionary
// rather than an ordinary typed value.
function encodeRawSection(entries) {
  const headerLen = 8 + entries.length * 8;
  let at = headerLen;
  const offsets = entries.map(([, body]) => { const o = at; at += body.length; return o; });
  const head = Buffer.alloc(headerLen);
  head.writeUInt32LE(at, 0);
  head.writeUInt32LE(entries.length, 4);
  entries.forEach(([id], i) => {
    head.writeUInt32LE(id, 8 + i * 8);
    head.writeUInt32LE(offsets[i], 8 + i * 8 + 4);
  });
  return Buffer.concat([head, ...entries.map(([, body]) => body)]);
}

// The dictionary property (id 0) that names user-defined properties.
function encodeDictionary(names) {
  const parts = [];
  const count = Buffer.alloc(4);
  count.writeUInt32LE(names.size);
  parts.push(count);
  for (const [id, name] of names) {
    const s = Buffer.from(`${name}\0`, 'latin1');
    const e = Buffer.alloc(8 + s.length);
    e.writeUInt32LE(id, 0);
    e.writeUInt32LE(s.length, 4);
    s.copy(e, 8);
    parts.push(e);
  }
  return Buffer.concat(parts);
}

function propertySet(sections, osType = 2) {
  const head = Buffer.alloc(28 + sections.length * 20);
  head.writeUInt16LE(0xfffe, 0);   // byte order
  head.writeUInt16LE(0, 2);        // format version
  head.writeUInt16LE(0, 4);        // OS minor
  head.writeUInt16LE(osType, 6);   // OS type: 2 is Windows
  head.writeUInt32LE(sections.length, 24);

  const bodies = [];
  let at = head.length;
  sections.forEach((sec, i) => {
    sec.fmtid.copy(head, 28 + i * 20);
    head.writeUInt32LE(at, 28 + i * 20 + 16);
    bodies.push(sec.body);
    at += sec.body.length;
  });
  return Buffer.concat([head, ...bodies]);
}

// --- container ---

// streams: [{name, data}]. Everything is written into the mini stream, which
// is where a real Office file keeps its property sets. The directory is a
// flat list rather than the red-black tree a real writer builds, because the
// reader walks the entries linearly and never follows the sibling links.
function build(streams) {
  // Anything at or over the cutoff is a normal-sector stream, as in a real
  // file; everything smaller goes in the mini stream.
  const CUTOFF = 4096;
  const mini = streams.filter((s) => s.data.length < CUTOFF);
  const big = streams.filter((s) => s.data.length >= CUTOFF);

  const miniChunks = [];
  const placed = [];
  let miniSector = 0;
  for (const s of mini) {
    const sectors = Math.max(1, Math.ceil(s.data.length / MINI));
    const padded = Buffer.alloc(sectors * MINI);
    s.data.copy(padded);
    miniChunks.push(padded);
    placed.push({ ...s, start: miniSector, sectors, mini: true });
    miniSector += sectors;
  }
  const miniData = Buffer.concat(miniChunks);

  // Lay the normal sectors out in order, chaining each run as it is claimed.
  const fatChain = [];
  let next = 0;
  const claim = (count, label) => {
    const start = next;
    for (let i = 0; i < count; i++) {
      fatChain[next + i] = i === count - 1 ? ENDOFCHAIN : next + i + 1;
    }
    next += count;
    return { start, count, label };
  };

  const miniStream = claim(Math.max(1, Math.ceil(miniData.length / SECTOR)), 'mini stream');
  const bigPlaced = big.map((s) => {
    const run = claim(Math.ceil(s.data.length / SECTOR), s.name);
    placed.push({ ...s, start: run.start, sectors: run.count, mini: false });
    return { ...s, run };
  });
  const miniFatRun = claim(Math.max(1, Math.ceil(miniSector * 4 / SECTOR)), 'mini FAT');
  const dirRun = claim(Math.ceil((1 + streams.length) * 128 / SECTOR), 'directory');
  // The FAT has to describe itself, so its size depends on the total, which
  // depends on its size. One round of settling is enough at this scale.
  let fatCount = 1;
  while ((next + fatCount) * 4 > fatCount * SECTOR) fatCount++;
  const fatRun = claim(fatCount, 'FAT');
  for (let i = 0; i < fatCount; i++) fatChain[fatRun.start + i] = FATSECT;
  const totalSectors = next;

  // Mini FAT: each mini stream's sectors chained, then ENDOFCHAIN.
  const miniFat = Buffer.alloc(miniFatRun.count * SECTOR, 0xff);
  for (const s of placed) {
    if (!s.mini) continue;
    for (let i = 0; i < s.sectors; i++) {
      miniFat.writeUInt32LE(i === s.sectors - 1 ? ENDOFCHAIN : s.start + i + 1, (s.start + i) * 4);
    }
  }

  const fat = Buffer.alloc(fatRun.count * SECTOR, 0xff);
  for (let i = 0; i < totalSectors; i++) {
    if (fatChain[i] !== undefined) fat.writeUInt32LE(fatChain[i], i * 4);
  }

  // Directory: the root entry, then one per stream, in the order given.
  const dir = Buffer.alloc(dirRun.count * SECTOR);
  const dirEntries = dirRun.count * (SECTOR / 128);
  const miniFatSector = miniFatRun.start;
  const dirSector = dirRun.start;
  const writeEntry = (i, name, type, start, size) => {
    const p = i * 128;
    const n = Buffer.from(`${name}\0`, 'ucs2');
    n.copy(dir, p);
    dir.writeUInt16LE(n.length, p + 64);
    dir[p + 66] = type;
    dir[p + 67] = 1;                         // black
    dir.writeUInt32LE(FREESECT, p + 68);     // left
    dir.writeUInt32LE(FREESECT, p + 72);     // right
    dir.writeUInt32LE(FREESECT, p + 76);     // child
    dir.writeBigUInt64LE(filetime(new Date('2024-02-16T20:22:08Z')), p + 108);
    dir.writeUInt32LE(start, p + 116);
    dir.writeBigUInt64LE(BigInt(size), p + 120);
  };
  writeEntry(0, 'Root Entry', 5, miniStream.start, miniData.length);
  placed.forEach((s, i) => writeEntry(i + 1, s.name, 2, s.start, s.data.length));
  for (let i = 1 + placed.length; i < dirEntries; i++) dir[i * 128 + 66] = 0;

  // Header.
  const header = Buffer.alloc(SECTOR);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x3e, 24);
  header.writeUInt16LE(3, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30);          // 512-byte sectors
  header.writeUInt16LE(6, 32);          // 64-byte mini sectors
  header.writeUInt32LE(fatRun.count, 44);
  header.writeUInt32LE(dirSector, 48);
  header.writeUInt32LE(CUTOFF, 56);
  header.writeUInt32LE(miniFatSector, 60);
  header.writeUInt32LE(miniFatRun.count, 64);
  header.writeUInt32LE(ENDOFCHAIN, 68);
  header.writeUInt32LE(0, 72);
  for (let i = 0; i < 109; i++) {
    header.writeUInt32LE(i < fatRun.count ? fatRun.start + i : FREESECT, 76 + i * 4);
  }

  const body = Buffer.alloc(totalSectors * SECTOR);
  miniData.copy(body, miniStream.start * SECTOR);
  for (const s of bigPlaced) s.data.copy(body, s.run.start * SECTOR);
  miniFat.copy(body, miniFatRun.start * SECTOR);
  dir.copy(body, dirRun.start * SECTOR);
  fat.copy(body, fatRun.start * SECTOR);
  return Buffer.concat([header, body]);
}

module.exports = {
  encodeValue,
  build, propertySet, encodeSection, encodeRawSection, encodeDictionary,
  FMTID_SUMMARY, FMTID_DOCSUMMARY, filetime, duration,
};
