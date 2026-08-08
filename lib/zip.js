'use strict';
// Minimal ZIP reader/writer. Office (.docx/.xlsx/.pptx) and OpenDocument
// (.odt/.ods/.odp) files are ZIP archives, so this is the front door for
// most of what MetaPeek understands.
const zlib = require('zlib');

// A ceiling on what one entry may inflate to. The size in the central
// directory is a claim by whoever wrote the file, not a fact: a 204 KB zip
// declaring `size: 100` inflates to 200 MB quite happily, so any budget
// checked against the declared size is checked against a number the file
// chose. This is enforced by zlib itself, during the inflate, which is the
// only place it cannot be lied to.
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOC = 0x07064b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

// DOS date/time is local time with 2-second resolution. It carries no zone,
// so we build it as UTC-naive and label it as such upstream.
function dosToDate(time, date) {
  if (!date) return null;
  const day = date & 0x1f;
  const month = ((date >> 5) & 0x0f) - 1;
  const year = ((date >> 9) & 0x7f) + 1980;
  const sec = (time & 0x1f) * 2;
  const min = (time >> 5) & 0x3f;
  const hour = (time >> 11) & 0x1f;
  if (month < 0 || month > 11 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month, day, hour, min, sec));
  return isNaN(d.getTime()) ? null : d;
}

// Extra-field 0x5455 carries real UTC timestamps; 0x0001 carries ZIP64 sizes.
function parseExtra(buf, entry) {
  let p = 0;
  while (p + 4 <= buf.length) {
    const id = buf.readUInt16LE(p);
    const size = buf.readUInt16LE(p + 2);
    const body = buf.subarray(p + 4, p + 4 + size);
    if (id === 0x5455 && body.length >= 5) {
      const flags = body[0];
      let q = 1;
      if (flags & 1 && q + 4 <= body.length) {
        entry.utcModified = new Date(body.readUInt32LE(q) * 1000);
        q += 4;
      }
    } else if (id === 0x0001) {
      let q = 0;
      if (entry.size === 0xffffffff && q + 8 <= body.length) { entry.size = Number(body.readBigUInt64LE(q)); q += 8; }
      if (entry.compressedSize === 0xffffffff && q + 8 <= body.length) { entry.compressedSize = Number(body.readBigUInt64LE(q)); q += 8; }
      if (entry.headerOffset === 0xffffffff && q + 8 <= body.length) { entry.headerOffset = Number(body.readBigUInt64LE(q)); q += 8; }
    }
    p += 4 + size;
  }
}

function findEOCD(buf) {
  const max = Math.min(buf.length, 65557);
  for (let i = buf.length - 22; i >= buf.length - max && i >= 0; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

class ZipFile {
  constructor(buf, entries) {
    this.buf = buf;
    this.entries = entries;
    this.byName = new Map(entries.map((e) => [e.name, e]));
  }
  has(name) { return this.byName.has(name); }
  names() { return this.entries.map((e) => e.name); }

  read(name, limit) {
    const e = this.byName.get(name);
    if (!e) return null;
    return this.readEntry(e, limit);
  }

  // `limit` caps what this entry may inflate to. An entry that exceeds it
  // comes back null, the same as one that is corrupt: both mean "there is
  // nothing here this can safely read", and every caller already handles it.
  readEntry(e, limit) {
    const buf = this.buf;
    const off = e.headerOffset;
    if (off + 30 > buf.length || buf.readUInt32LE(off) !== SIG_LOC) return null;
    // Local header name/extra lengths can differ from the central directory's,
    // so the data offset must come from the local header.
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const start = off + 30 + nameLen + extraLen;
    const end = start + e.compressedSize;
    if (end > buf.length) return null;
    const raw = buf.subarray(start, end);
    const maxOutputLength = Math.max(1, Math.min(limit || MAX_ENTRY_BYTES, MAX_ENTRY_BYTES));
    try {
      // Stored entries cannot expand: what is on disk is the whole of it.
      if (e.method === 0) return Buffer.from(raw);
      // deflate64 is close enough to deflate to be worth trying, and to fail
      // loudly rather than quietly when it is not.
      if (e.method === 8 || e.method === 9) return zlib.inflateRawSync(raw, { maxOutputLength });
      return null;
    } catch {
      return null;
    }
  }

  readText(name, limit) {
    const b = this.read(name, limit);
    if (!b) return null;
    // Strip a UTF-8 BOM; Word writes one on some parts.
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.subarray(3).toString('utf8');
    return b.toString('utf8');
  }
}

function open(buf) {
  const eocdOff = findEOCD(buf);
  if (eocdOff < 0) return null;
  let count = buf.readUInt16LE(eocdOff + 10);
  let cenOff = buf.readUInt32LE(eocdOff + 16);
  let cenSize = buf.readUInt32LE(eocdOff + 12);

  // ZIP64 for archives over 4 GB or 65535 entries.
  if (cenOff === 0xffffffff || count === 0xffff) {
    const locOff = eocdOff - 20;
    if (locOff >= 0 && buf.readUInt32LE(locOff) === SIG_EOCD64_LOC) {
      const z64 = Number(buf.readBigUInt64LE(locOff + 8));
      if (z64 >= 0 && z64 + 56 <= buf.length && buf.readUInt32LE(z64) === SIG_EOCD64) {
        count = Number(buf.readBigUInt64LE(z64 + 32));
        cenSize = Number(buf.readBigUInt64LE(z64 + 40));
        cenOff = Number(buf.readBigUInt64LE(z64 + 48));
      }
    }
  }
  if (cenOff < 0 || cenOff > buf.length) return null;

  const entries = [];
  let p = cenOff;
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== SIG_CEN) break;
    const flags = buf.readUInt16LE(p + 8);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const entry = {
      name: buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1'),
      method: buf.readUInt16LE(p + 10),
      dosTime: buf.readUInt16LE(p + 12),
      dosDate: buf.readUInt16LE(p + 14),
      crc: buf.readUInt32LE(p + 16),
      compressedSize: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      versionMadeBy: buf.readUInt16LE(p + 4),
      headerOffset: buf.readUInt32LE(p + 42),
      utcModified: null,
    };
    entry.modified = dosToDate(entry.dosTime, entry.dosDate);
    parseExtra(buf.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen), entry);
    entries.push(entry);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries.length ? new ZipFile(buf, entries) : null;
}

// --- writing (used by the scrubber) ---

function dateToDos(d) {
  const year = Math.max(1980, d.getUTCFullYear());
  return {
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
  };
}

// files: [{ name, data:Buffer }] in the order they should appear.
function write(files, stamp) {
  const when = dateToDos(stamp || new Date(Date.UTC(1980, 0, 1)));
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    // OpenDocument requires its "mimetype" entry to be stored uncompressed,
    // so callers can force it.
    const deflated = f.store ? f.data : zlib.deflateRawSync(f.data, { level: 9 });
    const useStore = f.store || deflated.length >= f.data.length;
    const body = useStore ? f.data : deflated;
    const method = useStore ? 0 : 8;
    const crc = zlib.crc32 ? zlib.crc32(f.data) : crc32(f.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOC, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(when.time, 10);
    local.writeUInt16LE(when.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, body);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(SIG_CEN, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(when.time, 12);
    cen.writeUInt16LE(when.date, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);

    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, eocd]);
}

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

module.exports = { open, write, dosToDate };
