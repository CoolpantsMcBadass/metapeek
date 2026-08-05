'use strict';
// Legacy Office (.doc/.xls/.ppt) uses the Compound File Binary Format: a
// small filesystem inside a single file. The metadata lives in two special
// streams that Office has written the same way since 1997.
const { looksIdentifying, harvestStrings, usernameFromPath } = require('./report');
const { row } = require('./ooxml');

const SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;

const KIND_BY_EXT = {
  doc: 'Word 97-2003 document', dot: 'Word 97-2003 template',
  xls: 'Excel 97-2003 workbook', xlt: 'Excel 97-2003 template',
  ppt: 'PowerPoint 97-2003 presentation', pps: 'PowerPoint 97-2003 slideshow',
  msg: 'Outlook message',
};

function isOle(buf) {
  return buf.length > 512 && buf.subarray(0, 8).equals(SIGNATURE);
}

function readContainer(buf) {
  const sectorShift = buf.readUInt16LE(30);
  const miniSectorShift = buf.readUInt16LE(32);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  if (sectorSize !== 512 && sectorSize !== 4096) return null;

  const numFatSectors = buf.readUInt32LE(44);
  const dirStart = buf.readUInt32LE(48);
  const miniCutoff = buf.readUInt32LE(56);
  const miniFatStart = buf.readUInt32LE(60);
  const numMiniFat = buf.readUInt32LE(64);
  const difatStart = buf.readUInt32LE(68);
  const numDifat = buf.readUInt32LE(72);

  const sectorOffset = (n) => (n + 1) * sectorSize;
  const readSector = (n) => {
    const off = sectorOffset(n);
    return off + sectorSize <= buf.length ? buf.subarray(off, off + sectorSize) : null;
  };

  // DIFAT: 109 entries in the header, then a chain of overflow sectors.
  const difat = [];
  for (let i = 0; i < 109; i++) {
    const v = buf.readUInt32LE(76 + i * 4);
    if (v === FREESECT) break;
    difat.push(v);
  }
  let next = difatStart;
  const perSector = sectorSize / 4 - 1;
  for (let i = 0; i < numDifat && next !== ENDOFCHAIN && next !== FREESECT; i++) {
    const s = readSector(next);
    if (!s) break;
    for (let j = 0; j < perSector; j++) {
      const v = s.readUInt32LE(j * 4);
      if (v !== FREESECT) difat.push(v);
    }
    next = s.readUInt32LE(perSector * 4);
  }

  // FAT: the sector allocation table for normal streams.
  const fat = [];
  for (const fs of difat.slice(0, Math.max(numFatSectors, difat.length))) {
    const s = readSector(fs);
    if (!s) continue;
    for (let i = 0; i < sectorSize / 4; i++) fat.push(s.readUInt32LE(i * 4));
  }
  if (!fat.length) return null;

  const chain = (start, limit) => {
    const out = [];
    let n = start;
    const seen = new Set();
    while (n !== ENDOFCHAIN && n !== FREESECT && n < limit.length && !seen.has(n)) {
      seen.add(n);
      out.push(n);
      n = limit[n];
      if (out.length > 200000) break;
    }
    return out;
  };

  const readChain = (start, size, mini, miniStreamBuf, miniFat) => {
    const unit = mini ? miniSectorSize : sectorSize;
    const table = mini ? miniFat : fat;
    const parts = [];
    for (const s of chain(start, table)) {
      if (mini) {
        const off = s * miniSectorSize;
        if (off + miniSectorSize <= miniStreamBuf.length) parts.push(miniStreamBuf.subarray(off, off + miniSectorSize));
      } else {
        const b = readSector(s);
        if (b) parts.push(b);
      }
      if (parts.length * unit >= size + unit) break;
    }
    return Buffer.concat(parts).subarray(0, size);
  };

  // Directory entries describe every stream in the container.
  const dirBytes = Buffer.concat(chain(dirStart, fat).map(readSector).filter(Boolean));
  const entries = [];
  for (let p = 0; p + 128 <= dirBytes.length; p += 128) {
    const nameLen = dirBytes.readUInt16LE(p + 64);
    if (nameLen < 2 || nameLen > 64) { entries.push(null); continue; }
    const name = dirBytes.subarray(p, p + nameLen - 2).toString('ucs2');
    const type = dirBytes[p + 66];
    const size = Number(dirBytes.readBigUInt64LE(p + 120) & 0xffffffffffffn);
    entries.push({
      name,
      type,
      start: dirBytes.readUInt32LE(p + 116),
      size,
      created: filetime(dirBytes, p + 100),
      modified: filetime(dirBytes, p + 108),
      clsid: dirBytes.subarray(p + 80, p + 96).toString('hex'),
    });
  }

  const root = entries.find((e) => e && e.type === 5);
  const miniFat = [];
  for (const s of chain(miniFatStart, fat).slice(0, numMiniFat || 1024)) {
    const b = readSector(s);
    if (!b) continue;
    for (let i = 0; i < sectorSize / 4; i++) miniFat.push(b.readUInt32LE(i * 4));
  }
  const miniStream = root && root.size ? Buffer.concat(chain(root.start, fat).map(readSector).filter(Boolean)) : Buffer.alloc(0);

  const streams = new Map();
  for (const e of entries) {
    if (!e || e.type !== 2 || !e.size) continue;
    const mini = e.size < miniCutoff;
    try {
      streams.set(e.name, { entry: e, data: readChain(e.start, e.size, mini, miniStream, miniFat) });
    } catch { /* skip an unreadable stream rather than fail the file */ }
  }
  return { streams, entries: entries.filter(Boolean), root, sectorSize };
}

function filetime(buf, off) {
  if (off + 8 > buf.length) return null;
  const ft = buf.readBigUInt64LE(off);
  if (ft === 0n) return null;
  const ms = Number(ft / 10000n) - 11644473600000;
  const d = new Date(ms);
  return isNaN(d.getTime()) || d.getUTCFullYear() < 1970 || d.getUTCFullYear() > 2200 ? null : d;
}

// --- property sets ---

const SUMMARY_PIDS = {
  2: 'Title', 3: 'Subject', 4: 'Author', 5: 'Keywords', 6: 'Comments', 7: 'Template',
  8: 'LastAuthor', 9: 'RevisionNumber', 10: 'TotalEditingTime', 11: 'LastPrinted',
  12: 'Created', 13: 'LastSaved', 14: 'PageCount', 15: 'WordCount', 16: 'CharCount',
  18: 'Application', 19: 'Security',
};
const DOCSUMMARY_PIDS = {
  2: 'Category', 3: 'PresentationFormat', 4: 'ByteCount', 5: 'LineCount', 6: 'ParagraphCount',
  7: 'SlideCount', 8: 'NoteCount', 9: 'HiddenCount', 10: 'MultimediaClips', 14: 'Manager',
  15: 'Company', 17: 'CharacterCountWithSpaces', 23: 'Version', 26: 'ContentType', 27: 'ContentStatus',
  28: 'Language', 29: 'DocumentVersion',
};

function parsePropertySet(buf, pids) {
  const out = {};
  if (buf.length < 48 || buf.readUInt16LE(0) !== 0xfffe) return out;
  const numSets = buf.readUInt32LE(24);
  const sections = [];
  for (let i = 0; i < Math.min(numSets, 4); i++) {
    const base = 28 + i * 20;
    if (base + 20 > buf.length) break;
    sections.push({ fmtid: buf.subarray(base, base + 16).toString('hex'), offset: buf.readUInt32LE(base + 16) });
  }
  out._osType = buf.readUInt16LE(6);

  sections.forEach((sec, idx) => {
    const base = sec.offset;
    if (base + 8 > buf.length) return;
    const count = buf.readUInt32LE(base + 4);
    if (count > 4096) return;
    const props = [];
    for (let i = 0; i < count; i++) {
      const p = base + 8 + i * 8;
      if (p + 8 > buf.length) break;
      props.push({ id: buf.readUInt32LE(p), off: base + buf.readUInt32LE(p + 4) });
    }
    let codepage = 1252;
    const cp = props.find((p) => p.id === 1);
    if (cp && cp.off + 6 <= buf.length) {
      const v = buf.readInt16LE(cp.off + 4);
      codepage = v < 0 ? v + 65536 : v;
    }
    // Section 2 of DocumentSummaryInformation holds user-defined names.
    const nameMap = {};
    if (idx > 0) {
      const dict = props.find((p) => p.id === 0);
      if (dict) Object.assign(nameMap, parseDictionary(buf, dict.off, codepage));
    }
    for (const p of props) {
      if (p.id === 0 || p.id === 1) continue;
      const key = idx === 0 ? pids[p.id] : nameMap[p.id];
      if (!key) continue;
      const v = readProp(buf, p.off, codepage);
      if (v !== null && v !== undefined && v !== '') out[key] = v;
    }
  });
  return out;
}

function parseDictionary(buf, off, codepage) {
  const map = {};
  if (off + 4 > buf.length) return map;
  const n = buf.readUInt32LE(off);
  let p = off + 4;
  for (let i = 0; i < Math.min(n, 512); i++) {
    if (p + 8 > buf.length) break;
    const id = buf.readUInt32LE(p);
    const len = buf.readUInt32LE(p + 4);
    p += 8;
    if (codepage === 1200) {
      map[id] = buf.subarray(p, p + len * 2).toString('ucs2').replace(/\0.*$/, '');
      p += len * 2;
      if (p % 4) p += 4 - (p % 4);
    } else {
      map[id] = decodeAnsi(buf.subarray(p, p + len), codepage).replace(/\0.*$/, '');
      p += len;
    }
  }
  return map;
}

function decodeAnsi(b, codepage) {
  const enc = codepage === 65001 ? 'utf8' : 'latin1';
  try { return b.toString(enc); } catch { return b.toString('latin1'); }
}

function readProp(buf, off, codepage) {
  if (off + 4 > buf.length) return null;
  const type = buf.readUInt32LE(off);
  const d = off + 4;
  switch (type) {
    case 2: return buf.readInt16LE(d);
    case 3: case 22: return buf.readInt32LE(d);
    case 19: case 23: return buf.readUInt32LE(d);
    case 20: return Number(buf.readBigInt64LE(d));
    case 5: return buf.readDoubleLE(d);
    case 11: return buf.readInt16LE(d) !== 0;
    case 30: { const n = buf.readUInt32LE(d); return decodeAnsi(buf.subarray(d + 4, d + 4 + n), codepage).replace(/\0+$/, '').trim(); }
    case 31: { const n = buf.readUInt32LE(d); return buf.subarray(d + 4, d + 4 + n * 2).toString('ucs2').replace(/\0+$/, '').trim(); }
    case 64: { const ft = buf.readBigUInt64LE(d); return ft === 0n ? null : { __filetime: ft.toString() }; }
    case 65: case 71: return null;
    default: return null;
  }
}

function ftToDate(v) {
  if (!v || !v.__filetime) return null;
  const ms = Number(BigInt(v.__filetime) / 10000n) - 11644473600000;
  const d = new Date(ms);
  return isNaN(d.getTime()) || d.getUTCFullYear() < 1970 || d.getUTCFullYear() > 2200 ? null : d;
}

// TotalEditingTime is a FILETIME-shaped duration, not a point in time.
function ftToMinutes(v) {
  if (!v || !v.__filetime) return null;
  const mins = Number(BigInt(v.__filetime) / 600000000n);
  return Number.isFinite(mins) && mins >= 0 && mins < 5_000_000 ? mins : null;
}

const OS_NAMES = { 0: 'Windows 16-bit', 1: 'Macintosh', 2: 'Windows' };

function parse(buf, report) {
  report.formatFamily = 'ole';
  report.format = `${KIND_BY_EXT[report.file.ext] || 'Legacy Office file'} (.${report.file.ext})`;

  const c = readContainer(buf);
  if (!c) {
    report.errors.push('The internal structure of this file could not be read; it may be damaged.');
    return report;
  }
  // A container whose directory is intact enough to parse but names nothing
  // is still a failed read. Saying nothing here would put an empty report in
  // front of somebody, which reads as "this file is clean" rather than as
  // "this file could not be opened".
  if (!c.streams.size) {
    report.errors.push('This file claims to be a compound document, but none of the streams inside it could be read. It is probably damaged or truncated.');
    return report;
  }

  const si = c.streams.get('\u0005SummaryInformation');
  const dsi = c.streams.get('\u0005DocumentSummaryInformation');
  const s = si ? parsePropertySet(si.data, SUMMARY_PIDS) : {};
  const ds = dsi ? parsePropertySet(dsi.data, DOCSUMMARY_PIDS) : {};

  report.person(s.Author, 'Created by', 'SummaryInformation');
  report.person(s.LastAuthor, 'Last saved by', 'SummaryInformation');
  report.person(ds.Manager, 'Listed as manager', 'DocumentSummaryInformation');
  if (ds.Company) report.org(ds.Company, 'DocumentSummaryInformation');

  report.time('Created', ftToDate(s.Created), 'SummaryInformation');
  report.time('Last modified', ftToDate(s.LastSaved), 'SummaryInformation');
  report.time('Last printed', ftToDate(s.LastPrinted), 'SummaryInformation');
  if (c.root && c.root.modified) report.time('Container last written', c.root.modified, 'Compound file directory');

  report.effort.minutes = ftToMinutes(s.TotalEditingTime);
  report.effort.revisions = parseInt(s.RevisionNumber, 10) || null;
  report.producer = s.Application || null;
  report.stats.words = s.WordCount || null;
  report.stats.pages = s.PageCount || null;
  report.stats.characters = s.CharCount || null;
  report.stats.slides = ds.SlideCount || null;
  report.stats.paragraphs = ds.ParagraphCount || null;

  if (s.Template && !/^Normal(\.dot)?$/i.test(s.Template)) report.path(s.Template, 'template', 'SummaryInformation');

  report.group('Document properties', [
    row('Title', s.Title),
    row('Subject', s.Subject),
    row('Author', s.Author, 'The name the copy of Office was registered to when the file was first saved.'),
    row('Last saved by', s.LastAuthor),
    row('Manager', ds.Manager),
    row('Company', ds.Company, 'Filled in from the Office installation, not typed by the author.'),
    row('Keywords', s.Keywords),
    row('Comments', s.Comments),
    row('Category', ds.Category),
    row('Template', s.Template, 'The template the document was built from. Full paths here can name a person or a file server.'),
    row('Written with', s.Application, 'The program that last saved this file.'),
    row('Created on', OS_NAMES[s._osType] || null, 'The operating system family that wrote the metadata.'),
    row('Editing time', report.effort.minutes != null ? `${report.effort.minutes} minutes` : null, 'Minutes the document spent open and being edited, totalled across every session.'),
    row('Revision number', report.effort.revisions, 'How many times the file has been saved.'),
    row('Pages', s.PageCount), row('Words', s.WordCount), row('Characters', s.CharCount),
    row('Slides', ds.SlideCount), row('Lines', ds.LineCount), row('Paragraphs', ds.ParagraphCount),
    row('Hidden slides', ds.HiddenCount || null),
    row('Security', s.Security ? securityLabel(s.Security) : null),
  ]);

  const custom = Object.entries(ds).filter(([k]) => !Object.values(DOCSUMMARY_PIDS).includes(k) && !k.startsWith('_'));
  if (custom.length) {
    report.group('Custom properties', custom.map(([k, v]) => row(k, formatValue(v))), { collapsed: true });
    report.leak('low', 'Custom properties are attached to this file',
      `${custom.length} extra field${custom.length === 1 ? '' : 's'} added by a person or by a document system.`,
      'DocumentSummaryInformation', 'File > Properties > Custom in older Office.');
  }

  report.group('Streams inside the file', c.entries
    .filter((e) => e.type === 2)
    .slice(0, 40)
    .map((e) => row(e.name.replace(/[\0-\u001f]/g, '·'), `${e.size.toLocaleString()} bytes`)),
    { collapsed: true });

  savedByHistory(buf, report);
  legacyWarnings(c, report, ds);

  report.scrub = {
    supported: false,
    reason: 'Rewriting a 1997-era Office file safely is beyond what this tool will risk, because a bad edit corrupts the whole document.',
    actions: [
      'Open it in Word or Excel and use File > Save As to save a modern .docx or .xlsx, then scrub that copy here',
      'Or use File > Info > Check for Issues > Inspect Document after converting',
    ],
  };
  return report;
}

// Word keeps the last ten places the file was saved to, path and all, in a
// table stream. Reading the exact structure is fragile, so this looks for
// the strings themselves, in both of the encodings Office uses.
function savedByHistory(buf, report) {
  const ascii = buf.toString('latin1');
  const wide = buf.toString('ucs2');
  const found = mergeFound(harvestStrings(ascii), harvestStrings(wide));

  const paths = [...new Set([...found.unc, ...found.winPaths, ...found.macPaths])]
    .filter((p) => p.length > 8 && /[\\\/]/.test(p));
  const users = new Set();
  for (const p of paths) {
    report.path(p, 'stored save location', 'file internals');
    const u = usernameFromPath(p);
    if (u && looksIdentifying(u)) users.add(u);
  }
  users.forEach((u) => report.person(u, 'Username inside a stored file path', 'file internals'));
  found.emails.forEach((e) => report.email(e, 'file internals'));

  if (paths.length) {
    report.group('Locations recorded inside the file', paths.slice(0, 30).map((p) => row('Path', p)), { collapsed: paths.length > 8 });
    const shares = paths.filter((p) => p.startsWith('\\\\'));
    report.leak('high', 'This file remembers where it has been saved',
      `Word 97-2003 keeps a list of the last places the document was saved, complete paths included. ${paths.length} location${paths.length === 1 ? '' : 's'} ${paths.length === 1 ? 'is' : 'are'} still in this file${users.size ? `, naming the account${users.size === 1 ? '' : 's'} ${[...users].join(', ')}` : ''}${shares.length ? `, and ${shares.length} of them ${shares.length === 1 ? 'is' : 'are'} a network share` : ''}.`,
      'file internals',
      'Converting to .docx drops this history. Save As > Word Document, then delete the old file.');
  }
}

function mergeFound(a, b) {
  const out = {};
  for (const k of ['emails', 'unc', 'winPaths', 'macPaths']) out[k] = [...new Set([...(a[k] || []), ...(b[k] || [])])];
  return out;
}

function legacyWarnings(c, report, ds) {
  const hasMacros = [...c.streams.keys()].some((n) => /^_VBA_PROJECT|^VBA$|^Macros$/i.test(n)) ||
    c.entries.some((e) => /Macros|_VBA_PROJECT_CUR/i.test(e.name));
  if (hasMacros) {
    report.leak('medium', 'This file contains macros',
      'A VBA macro project is stored inside. Macros are code and run with your permissions if you enable them.',
      'VBA project', 'Only enable macros in a file you were expecting from someone you trust.');
  }
  report.note('This is a pre-2007 Office format. It stores far more about its own history than the modern formats do, and Office has no built-in way to clean it.');
}

function securityLabel(v) {
  const flags = [];
  if (v & 1) flags.push('password protected');
  if (v & 2) flags.push('read-only recommended');
  if (v & 4) flags.push('annotations locked');
  if (v & 8) flags.push('form fields locked');
  return flags.length ? flags.join(', ') : 'none';
}

function formatValue(v) {
  if (v && v.__filetime) { const d = ftToDate(v); return d ? d.toISOString() : null; }
  return typeof v === 'boolean' ? (v ? 'Yes' : 'No') : v;
}

module.exports = { parse, isOle, readContainer, parsePropertySet, SUMMARY_PIDS, DOCSUMMARY_PIDS, ftToDate };
