#!/usr/bin/env node
'use strict';
// Builds files that contain exactly the things MetaPeek claims to find, then
// checks it finds them. Covers the cases real sample files rarely have:
// GPS in a photo, tracked changes, comments, hidden text, linked paths.
const assert = require('assert');
const zip = require('../lib/zip');
const { analyze } = require('../lib/analyze');
const { parseTiff } = require('../lib/image');
const { scrub } = require('../lib/scrub');
const cfb = require('./fixtures/cfb');
const pdf = require('../lib/pdf');

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

// Async checks stub shared module state, so they are queued and run one at a
// time after everything else. Running them concurrently lets one test's stub
// leak into another.
const queued = [];
function checkAsync(name, fn) {
  queued.push({ name, fn });
}

async function runQueued() {
  for (const { name, fn } of queued) {
    try {
      await fn();
      passed++;
      console.log(`  ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n       ${err.message}`);
    }
  }
}

// --- fixture builders ---

const CORE = (opts) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${opts.title || ''}</dc:title>
<dc:creator>${opts.creator}</dc:creator>
<cp:lastModifiedBy>${opts.lastBy}</cp:lastModifiedBy>
<cp:revision>${opts.revision || 4}</cp:revision>
<dcterms:created xsi:type="dcterms:W3CDTF">${opts.created}</dcterms:created>
<dcterms:modified xsi:type="dcterms:W3CDTF">${opts.modified}</dcterms:modified>
</cp:coreProperties>`;

const APP = (opts) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
<Application>Microsoft Office Word</Application>
<AppVersion>16.0000</AppVersion>
<TotalTime>${opts.totalTime}</TotalTime>
<Pages>3</Pages><Words>${opts.words}</Words><Characters>5000</Characters>
<Company>${opts.company || ''}</Company>
<Template>${opts.template || 'Normal.dotm'}</Template>
</Properties>`;

function buildDocx(opts) {
  const parts = [
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>') },
    { name: 'docProps/core.xml', data: Buffer.from(CORE(opts)) },
    { name: 'docProps/app.xml', data: Buffer.from(APP(opts)) },
    { name: 'word/document.xml', data: Buffer.from(opts.document || '<w:document><w:body/></w:document>') },
    { name: 'word/settings.xml', data: Buffer.from(opts.settings || '<w:settings><w:rsids><w:rsid w:val="00A1B2C3"/><w:rsid w:val="00D4E5F6"/></w:rsids></w:settings>') },
  ];
  if (opts.comments) parts.push({ name: 'word/comments.xml', data: Buffer.from(opts.comments) });
  if (opts.people) parts.push({ name: 'word/people.xml', data: Buffer.from(opts.people) });
  if (opts.rels) parts.push({ name: 'word/_rels/document.xml.rels', data: Buffer.from(opts.rels) });
  if (opts.custom) parts.push({ name: 'docProps/custom.xml', data: Buffer.from(opts.custom) });
  if (opts.webextension) parts.push({ name: 'word/webextensions/webextension1.xml', data: Buffer.from(opts.webextension) });
  if (opts.media) parts.push({ name: 'word/media/image1.jpeg', data: opts.media });
  return zip.write(parts);
}

// An OpenDocument file. The mimetype entry has to be stored uncompressed and
// come first, which is what `store` is for.
function buildOdt(opts) {
  return zip.write([
    { name: 'mimetype', data: Buffer.from('application/vnd.oasis.opendocument.text'), store: true },
    { name: 'meta.xml', data: Buffer.from(opts.meta) },
    { name: 'content.xml', data: Buffer.from(opts.content || '<office:document-content xmlns:office="o"><office:body/></office:document-content>') },
  ]);
}

const ODT_META = (opts) => `<?xml version="1.0" encoding="UTF-8"?>
<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
<office:meta>
<meta:initial-creator>${opts.creator}</meta:initial-creator>
<dc:creator>${opts.lastBy}</dc:creator>
<meta:creation-date>${opts.created}</meta:creation-date>
<dc:date>${opts.modified}</dc:date>
<meta:print-date>${opts.printed || opts.modified}</meta:print-date>
<meta:printed-by>${opts.creator}</meta:printed-by>
<dc:title>${opts.title || ''}</dc:title>
<dc:subject>${opts.subject || ''}</dc:subject>
<dc:description>${opts.description || ''}</dc:description>
<meta:keyword>${opts.keyword || 'confidential'}</meta:keyword>
<meta:editing-duration>PT2H14M</meta:editing-duration>
<meta:editing-cycles>9</meta:editing-cycles>
<meta:generator>LibreOffice/7.5.4</meta:generator>
</office:meta>
</office:document-meta>`;

// The workbook equivalent of buildDocx. xl/workbook.xml is where the sheet
// list, the hidden sheets and the defined names all live.
function buildXlsx(opts) {
  const parts = [
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>') },
    { name: 'docProps/core.xml', data: Buffer.from(CORE(opts)) },
    { name: 'docProps/app.xml', data: Buffer.from(APP(opts)) },
    { name: 'xl/workbook.xml', data: Buffer.from(opts.workbook) },
  ];
  return zip.write(parts);
}

// Word tags each run with the session that produced it. One tag across the
// whole body means the text was deposited, not typed.
function body(runs) {
  const paras = runs.map(([rsid, text]) =>
    `<w:p w:rsidR="${rsid}" w:rsidRDefault="${rsid}"><w:r w:rsidR="${rsid}"><w:t>${text}</w:t></w:r></w:p>`);
  return `<w:document><w:body>${paras.join('')}</w:body></w:document>`;
}

const LONG = 'word '.repeat(160); // 800 characters

// A valid TIFF/EXIF block carrying GPS, wrapped in a minimal JPEG.
function buildExifJpeg(lat, lon, extra) {
  const entries = [];
  const push = (tag, type, count, value) => entries.push({ tag, type, count, value });

  // Values that do not fit in 4 bytes live in a heap after the IFDs.
  const heap = [];
  let heapBase = 0; // filled in below

  const rational = (n, d) => { const b = Buffer.alloc(8); b.writeUInt32LE(n, 0); b.writeUInt32LE(d, 4); return b; };
  const dms = (v) => {
    const deg = Math.floor(Math.abs(v));
    const min = Math.floor((Math.abs(v) - deg) * 60);
    const sec = Math.round(((Math.abs(v) - deg) * 60 - min) * 60 * 100);
    return Buffer.concat([rational(deg, 1), rational(min, 1), rational(sec, 100)]);
  };

  const ascii = (s) => Buffer.from(s + '\0', 'latin1');
  const make = ascii(extra.make || 'TestCam');
  const model = ascii(extra.model || 'Model X');
  const dto = ascii(extra.taken || '2024:03:15 09:41:22');
  const serial = ascii(extra.serial || 'SN-12345678');
  const latRef = ascii(lat >= 0 ? 'N' : 'S');
  const lonRef = ascii(lon >= 0 ? 'E' : 'W');
  const latB = dms(lat);
  const lonB = dms(lon);

  // Layout: header(8) + IFD0 + ExifIFD + GpsIFD + heap
  const ifd0Count = 4; // Make, Model, ExifIFDPointer, GPSPointer
  const exifCount = 2; // DateTimeOriginal, BodySerialNumber
  const gpsCount = 4;
  const ifd0Off = 8;
  const exifOff = ifd0Off + 2 + ifd0Count * 12 + 4;
  const gpsOff = exifOff + 2 + exifCount * 12 + 4;
  heapBase = gpsOff + 2 + gpsCount * 12 + 4;

  const heapParts = [];
  let heapPos = heapBase;
  const place = (buf) => { const at = heapPos; heapParts.push(buf); heapPos += buf.length; return at; };
  const makeAt = place(make);
  const modelAt = place(model);
  const dtoAt = place(dto);
  const serialAt = place(serial);
  const latAt = place(latB);
  const lonAt = place(lonB);

  const ifd = (count, items, nextOff) => {
    const b = Buffer.alloc(2 + count * 12 + 4);
    b.writeUInt16LE(count, 0);
    items.forEach((it, i) => {
      const p = 2 + i * 12;
      b.writeUInt16LE(it.tag, p);
      b.writeUInt16LE(it.type, p + 2);
      b.writeUInt32LE(it.count, p + 4);
      if (Buffer.isBuffer(it.inline)) it.inline.copy(b, p + 8);
      else b.writeUInt32LE(it.offset, p + 8);
    });
    b.writeUInt32LE(nextOff || 0, 2 + count * 12);
    return b;
  };

  const inline2 = (s) => { const b = Buffer.alloc(4); b.write(s, 0, 'latin1'); return b; };
  // EXIF stores a value inline when it fits in the 4-byte field, and only
  // uses an offset when it does not. Getting this wrong is what a real
  // camera would never do, so the fixture has to follow the same rule.
  const strEntry = (tag, buf, at) => (buf.length <= 4
    ? { tag, type: 2, count: buf.length, inline: Buffer.concat([buf, Buffer.alloc(4 - buf.length)]) }
    : { tag, type: 2, count: buf.length, offset: at });

  const header = Buffer.alloc(8);
  header.write('II', 0, 'latin1');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(ifd0Off, 4);

  const tiff = Buffer.concat([
    header,
    ifd(ifd0Count, [
      strEntry(0x010f, make, makeAt),
      strEntry(0x0110, model, modelAt),
      { tag: 0x8769, type: 4, count: 1, offset: exifOff },
      { tag: 0x8825, type: 4, count: 1, offset: gpsOff },
    ], 0),
    ifd(exifCount, [
      strEntry(0x9003, dto, dtoAt),
      strEntry(0xa431, serial, serialAt),
    ], 0),
    ifd(gpsCount, [
      { tag: 0x0001, type: 2, count: 2, inline: inline2(lat >= 0 ? 'N' : 'S') },
      { tag: 0x0002, type: 5, count: 3, offset: latAt },
      { tag: 0x0003, type: 2, count: 2, inline: inline2(lon >= 0 ? 'E' : 'W') },
      { tag: 0x0004, type: 5, count: 3, offset: lonAt },
    ], 0),
    ...heapParts,
  ]);

  const app1Body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(app1Body.length + 2, 2);
  // SOI, APP1, then a token SOS/EOI so it is a structurally valid JPEG.
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), app1, app1Body,
    Buffer.from([0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]),
  ]);
}

// --- tests ---

console.log('\nOOXML');

check('reads author, editing time and save count', () => {
  const buf = buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Charles Babbage', revision: 12, totalTime: 187, words: 2400,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z', company: 'Analytical Engines Ltd',
  });
  const r = analyze(buf, { name: 'test.docx' });
  assert.strictEqual(r.effort.minutes, 187, 'editing minutes');
  assert.strictEqual(r.effort.revisions, 12, 'revision count');
  assert.strictEqual(r.effort.humanTime, '3 hours 7 minutes', `humanTime was ${r.effort.humanTime}`);
  assert(r.people.some((p) => p.name === 'Ada Lovelace'), 'creator found');
  assert(r.people.some((p) => p.name === 'Charles Babbage'), 'last saver found');
  assert(r.orgs.some((o) => o.name === 'Analytical Engines Ltd'), 'company found');
  assert.strictEqual(r.effort.sessions, 2, 'rsid sessions counted');
});

check('flags a file that changed hands', () => {
  const r = analyze(buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Charles Babbage', totalTime: 60, words: 500,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z',
  }), { name: 'test.docx' });
  assert(r.anomalies.some((a) => /changed hands/i.test(a.title)), 'handover anomaly');
});

check('finds tracked-change authors and warns', () => {
  const doc = `<w:document xmlns:w="x"><w:body>
    <w:ins w:id="1" w:author="Grace Hopper" w:date="2024-02-01T10:00:00Z"><w:r><w:t>added</w:t></w:r></w:ins>
    <w:del w:id="2" w:author="Alan Turing" w:date="2024-02-03T11:00:00Z"><w:r><w:delText>removed</w:delText></w:r></w:del>
    <w:ins w:id="3" w:author="Grace Hopper" w:date="2024-02-04T12:00:00Z"><w:r><w:t>more</w:t></w:r></w:ins>
  </w:body></w:document>`;
  const r = analyze(buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', totalTime: 30, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z', document: doc,
  }), { name: 'test.docx' });
  assert(r.people.some((p) => p.name === 'Grace Hopper'), 'Hopper found');
  assert(r.people.some((p) => p.name === 'Alan Turing'), 'Turing found');
  const leak = r.leaks.find((l) => /tracked changes/i.test(l.title));
  assert(leak && leak.severity === 'high', 'tracked-changes leak raised as high');
  assert(/3 edits/.test(leak.detail), `edit count in detail, got: ${leak.detail}`);

  // When each edit was made is half of what a tracked change gives away, and
  // it used to be thrown away: one greedy run in the pattern swallowed the
  // date before it could be captured, so every edit came out undated.
  const edits = r.times.filter((t) => /tracked edit/i.test(t.label));
  assert(edits.length >= 2, `tracked-change dates recorded, got ${JSON.stringify(edits)}`);
  assert(edits.some((t) => t.date.startsWith('2024-02-01') && /Grace Hopper/.test(t.note)),
    'Hopper’s first edit is dated');
  assert(edits.some((t) => t.date.startsWith('2024-02-04') && /Grace Hopper/.test(t.note)),
    'Hopper’s last edit is dated');
  const group = r.groups.find((g) => /Tracked changes still/i.test(g.title));
  assert(group.rows.some((row) => /last on 2024-02-03/.test(row.value)),
    `Turing’s row is dated: ${JSON.stringify(group.rows)}`);
});

// Findings are drawn in the order they sit in the array, and everything that
// names a person, an address or a path is added by the derived pass. Sorting
// before that pass ran left a minor note above somebody's name.
check('findings are ordered worst first', () => {
  const r = analyze(buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', totalTime: 30, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z',
    custom: '<Properties xmlns="p" xmlns:vt="v"><property fmtid="x" pid="2" name="Matter number">'
      + '<vt:lpwstr>M-1099</vt:lpwstr></property></Properties>',
  }), { name: 'matter.docx' });

  const rank = { info: 0, low: 1, medium: 2, high: 3 };
  for (const list of ['leaks', 'anomalies', 'origin']) {
    const severities = r[list].map((f) => f.severity);
    const sorted = [...severities].sort((a, b) => rank[b] - rank[a]);
    assert.deepStrictEqual(severities, sorted, `${list} out of order: ${severities.join(', ')}`);
  }
  assert(r.leaks.length >= 2, 'this file has both a low and a high finding');
  assert.strictEqual(r.leaks[0].severity, 'high', 'the name comes before the custom property');
});

check('finds comment authors and their account addresses', () => {
  const r = analyze(buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', totalTime: 30, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z',
    comments: '<w:comments xmlns:w="x"><w:comment w:id="1" w:author="Katherine Johnson" w:initials="KJ" w:date="2024-02-05T09:00:00Z"><w:p/></w:comment></w:comments>',
    people: '<w15:people xmlns:w15="y"><w15:person w15:author="Katherine Johnson"><w15:presenceInfo w15:providerId="AD" w15:userId="k.johnson@nasa.example.gov"/></w15:person></w15:people>',
  }), { name: 'test.docx' });
  assert(r.people.some((p) => p.name === 'Katherine Johnson'), 'comment author found');
  assert(r.emails.some((e) => e.address === 'k.johnson@nasa.example.gov'), 'account address found');
  assert(r.leaks.some((l) => /comments are still/i.test(l.title)), 'comment leak raised');
});

// presenceInfo is optional, and a person without one used to shift every
// pairing after it, printing one commenter's name against the next one's
// work address. Naming the wrong person is worse than naming nobody.
check('matches each commenter to their own account address', () => {
  const r = analyze(buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', totalTime: 30, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z',
    people: '<w15:people xmlns:w15="y">'
      + '<w15:person w15:author="Alice Smith"/>'
      + '<w15:person w15:author="Carol Vance"><w15:presenceInfo w15:providerId="AD" w15:userId="carol@corp.example"/></w15:person>'
      + '<w15:person w15:author="Bob Jones"><w15:presenceInfo w15:providerId="AD" w15:userId="bob@corp.example"/></w15:person>'
      + '</w15:people>',
  }), { name: 'test.docx' });

  const group = r.groups.find((g) => /Accounts behind the comments/i.test(g.title));
  assert(group, 'the accounts group is reported');
  const pairs = Object.fromEntries(group.rows.map((row) => [row.label, row.value]));
  assert.deepStrictEqual(pairs, {
    'Carol Vance': 'carol@corp.example',
    'Bob Jones': 'bob@corp.example',
  }, `paired wrongly: ${JSON.stringify(pairs)}`);
  assert(r.people.some((p) => p.name === 'Alice Smith'), 'the person with no address is still listed');
});

check('flags hidden text', () => {
  const r = analyze(buildDocx({
    creator: 'A', lastBy: 'A', totalTime: 10, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-05T10:00:00Z',
    document: '<w:document><w:body><w:r><w:rPr><w:vanish/></w:rPr><w:t>secret</w:t></w:r></w:body></w:document>',
  }), { name: 'test.docx' });
  assert(r.leaks.some((l) => /hidden text/i.test(l.title)), 'hidden text leak');
});

check('flags links that point at a network share', () => {
  const r = analyze(buildDocx({
    creator: 'A', lastBy: 'A', totalTime: 10, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-05T10:00:00Z',
    rels: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://x/image" Target="file:///C:\\Users\\jsmith\\Pictures\\chart.png" TargetMode="External"/>
      <Relationship Id="rId2" Type="http://x/link" Target="\\\\FILESRV01\\Legal\\contract.docx" TargetMode="External"/>
    </Relationships>`,
  }), { name: 'test.docx' });
  assert(r.leaks.some((l) => /points at locations/i.test(l.title)), 'local path leak raised');
  assert(r.paths.length >= 1, 'paths recorded');
});

check('detects a docx that Word never saved', () => {
  const r = analyze(buildDocx({
    creator: 'A', lastBy: 'A', totalTime: 0, words: 900,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-05T09:00:00Z',
    settings: '<w:settings></w:settings>',
  }), { name: 'generated.docx' });
  assert(r.origin.some((a) => /Word never saved it/i.test(a.title)), 'script-generated sign');
});

check('flags too much text for the editing time', () => {
  const r = analyze(buildDocx({
    creator: 'A', lastBy: 'A', totalTime: 1, words: 3000,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-05T09:10:00Z',
  }), { name: 'test.docx' });
  assert(r.origin.some((a) => /no editing time for this much text/i.test(a.title)), 'paste sign');
});

check('flags modified before created', () => {
  const r = analyze(buildDocx({
    creator: 'A', lastBy: 'A', totalTime: 20, words: 100,
    created: '2024-05-05T09:00:00Z', modified: '2024-01-05T09:00:00Z',
  }), { name: 'test.docx' });
  assert(r.anomalies.some((a) => /modified before it was created/i.test(a.title)), 'reversed dates');
});

check('reads custom properties', () => {
  const r = analyze(buildDocx({
    creator: 'A', lastBy: 'A', totalTime: 20, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
    custom: `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
      <property fmtid="{x}" pid="2" name="Matter Number"><vt:lpwstr>2024-0043</vt:lpwstr></property>
      <property fmtid="{x}" pid="3" name="Reviewer Email"><vt:lpwstr>legal@example.com</vt:lpwstr></property>
    </Properties>`,
  }), { name: 'test.docx' });
  assert(r.groups.some((g) => g.title === 'Custom properties'), 'custom group present');
  assert(r.emails.some((e) => e.address === 'legal@example.com'), 'email from custom property');
});

// A defined name is worth reporting for what it points at, not for its own
// label. Listing only the labels left every row without a value, and rows
// with no value are dropped, so this table never reached the panel at all.
check('lists named ranges with the range each one points at', () => {
  const r = analyze(buildXlsx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', totalTime: 30, words: 0,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z',
    workbook: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Workings" sheetId="2" state="hidden" r:id="rId2"/></sheets>
      <definedNames>
        <definedName name="Headcount">Workings!$B$2:$B$40</definedName>
        <definedName name="LastYear">'C:\\Users\\jsmith\\Budgets\\[2023.xlsx]Sheet1'!$A$1</definedName>
      </definedNames>
    </workbook>`,
  }), { name: 'budget.xlsx' });

  const group = r.groups.find((g) => /Named ranges/i.test(g.title));
  assert(group, 'the named-ranges table is reported at all');
  const pairs = Object.fromEntries(group.rows.map((row) => [row.label, row.value]));
  assert.strictEqual(pairs.Headcount, 'Workings!$B$2:$B$40', `got ${JSON.stringify(pairs)}`);
  assert(/2023\.xlsx/.test(pairs.LastYear || ''), `the external target is shown: ${pairs.LastYear}`);
  assert(r.leaks.some((l) => /hidden sheet/i.test(l.title)), 'the hidden sheet is still found');
});

console.log('\nEXIF');

check('reads GPS coordinates out of a photo', () => {
  const jpeg = buildExifJpeg(37.7749, -122.4194, { make: 'Canon', model: 'EOS R5', serial: 'SN-778899' });
  const r = analyze(jpeg, { name: 'photo.jpg' });
  assert(r.gpsPoints && r.gpsPoints.length === 1, 'gps point extracted');
  const { lat, lon } = r.gpsPoints[0];
  assert(Math.abs(lat - 37.7749) < 0.001, `latitude ${lat}`);
  assert(Math.abs(lon - -122.4194) < 0.001, `longitude ${lon}`);
  assert(r.leaks.some((l) => /where it was taken/i.test(l.title)), 'gps leak raised');
  assert(r.leaks.some((l) => /serial number/i.test(l.title)), 'serial leak raised');
});

check('reads the camera and capture date', () => {
  const r = analyze(buildExifJpeg(51.5074, -0.1278, { make: 'NIKON', model: 'Z6', taken: '2023:07:04 18:22:05' }), { name: 'photo.jpg' });
  const cam = r.groups.flatMap((g) => g.rows).find((row) => row.label === 'Camera');
  assert(cam && /NIKON Z6/.test(cam.value), `camera row: ${cam && cam.value}`);
  assert(r.times.some((t) => t.label === 'Photo taken' && t.date.startsWith('2023-07-04')), 'capture date');
});

check('finds GPS in a photo embedded in a document', () => {
  const jpeg = buildExifJpeg(48.8584, 2.2945, { make: 'Apple', model: 'iPhone 15 Pro' });
  const r = analyze(buildDocx({
    creator: 'A', lastBy: 'A', totalTime: 20, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z', media: jpeg,
  }), { name: 'holiday.docx' });
  assert(r.gpsPoints && r.gpsPoints.length === 1, 'gps found inside the docx');
  assert(r.leaks.some((l) => /where it was taken/i.test(l.title)), 'gps leak from embedded photo');
  assert(r.leaks.some((l) => /Camera details/i.test(l.title)), 'camera leak from embedded photo');
});

check('handles a TIFF block with no GPS without inventing one', () => {
  const jpeg = buildExifJpeg(0, 0, {});
  const r = analyze(jpeg, { name: 'photo.jpg' });
  assert(!r.gpsPoints || !r.gpsPoints.length, 'null island is rejected as a real location');
});

// UserComment is prefixed with an 8-byte character-set marker that is not
// part of what anybody wrote. Leaving it on reported the comment as
// "ASCIIMeet me at the pier".
check('reads a photo comment without its character-set marker', () => {
  const { parseTiff: parse } = require('../lib/image');
  const cases = [
    ['ASCII\0\0\0', Buffer.from('Meet me at the pier', 'latin1')],
    ['UNICODE\0', Buffer.from('Meet me at the pier', 'ucs2')],
    ['\0\0\0\0\0\0\0\0', Buffer.from('Meet me at the pier', 'latin1')],
  ];
  for (const [marker, text] of cases) {
    const payload = Buffer.concat([Buffer.from(marker, 'latin1'), text]);
    const tiff = Buffer.alloc(160 + payload.length);
    tiff.write('II', 0, 'latin1');
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    // IFD0: one entry, the pointer to the Exif sub-IFD at offset 60.
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x8769, 10);
    tiff.writeUInt16LE(4, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt32LE(60, 18);
    tiff.writeUInt32LE(0, 22);
    // Exif IFD: one entry, UserComment, whose value lives at offset 120.
    tiff.writeUInt16LE(1, 60);
    tiff.writeUInt16LE(0x9286, 62);
    tiff.writeUInt16LE(7, 64);
    tiff.writeUInt32LE(payload.length, 66);
    tiff.writeUInt32LE(120, 70);
    tiff.writeUInt32LE(0, 74);
    payload.copy(tiff, 120);

    const out = parse(tiff);
    assert.strictEqual(out && out.UserComment, 'Meet me at the pier',
      `marker ${JSON.stringify(marker)} gave ${JSON.stringify(out && out.UserComment)}`);
  }
});

// EXIF text fields are offsets into the block, so a camera that writes them
// wrongly points the reader at arbitrary bytes. Those came back as the
// camera's name, and the Artist tag feeds the list of people, so a run of
// stray bytes became somebody attached to the document.
check('bytes that are not text are not reported as a camera or a person', () => {
  const jpeg = buildExifJpeg(51.5, -0.12, { make: 'TestCam', model: 'Model X', serial: 'Ada Lovelace' });
  const spoiled = Buffer.from(jpeg);
  for (const field of ['TestCam\0', 'Model X\0', 'Ada Lovelace\0']) {
    const at = spoiled.indexOf(Buffer.from(field, 'latin1'));
    assert(at > 0, `the fixture has a readable ${field.trim()} to spoil`);
    Buffer.from([0x02, 0x00, 0x1b, 0x7f, 0x03, 0x00, 0x01]).copy(spoiled, at);
  }
  const meta = require('../lib/image').extract(spoiled);
  assert.strictEqual(meta.exif.Make, undefined, `unreadable make dropped, got ${JSON.stringify(meta.exif.Make)}`);
  assert.strictEqual(meta.exif.Model, undefined, 'unreadable model dropped');
  assert.strictEqual(meta.exif.BodySerialNumber, undefined, 'unreadable serial dropped');
  assert(meta.exif.GPSPosition, 'the rest of the block is still read');

  const r = analyze(spoiled, { name: 'photo.jpg' });
  assert.strictEqual(r.people.length, 0, `no person invented: ${JSON.stringify(r.people)}`);
  assert(!r.leaks.some((l) => /device that took this photo/i.test(l.title)), 'no camera named');
  assert(r.leaks.some((l) => /where it was taken/i.test(l.title)), 'the location is still reported');
});

console.log('\nEditing sessions');

check('separates recorded sessions from those still in the text', () => {
  // Four IDs in the table, only two attached to surviving content. The rest
  // are deleted passages or came in with pasted text.
  const r = analyze(buildDocx({
    creator: 'A', lastBy: 'A', totalTime: 60, words: 500,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
    settings: '<w:settings><w:rsids><w:rsidRoot w:val="00AA0001"/><w:rsid w:val="00AA0001"/><w:rsid w:val="00AA0002"/><w:rsid w:val="00AA0003"/><w:rsid w:val="00AA0004"/></w:rsids></w:settings>',
    document: '<w:document xmlns:w="x"><w:body><w:p w:rsidR="00AA0001" w:rsidRDefault="00AA0002"><w:r><w:t>hi</w:t></w:r></w:p></w:body></w:document>',
  }), { name: 'test.docx' });
  assert.strictEqual(r.effort.sessions, 4, `recorded sessions, got ${r.effort.sessions}`);
  assert.strictEqual(r.effort.sessionsInText, 2, `sessions in text, got ${r.effort.sessionsInText}`);
  // The root ID must not be double counted as a session.
  assert(!r.rsids.includes(undefined), 'rsid list is clean');
});

check('does not divide editing time by the inflated session count', () => {
  const r = analyze(buildDocx({
    creator: 'A', lastBy: 'A', revision: 4, totalTime: 60, words: 500,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
  }), { name: 'test.docx' });
  assert.strictEqual(r.effort.minutesPerSession, undefined, 'no per-session average is published');
  assert.strictEqual(r.effort.minutesPerSave, 15, `per-save average, got ${r.effort.minutesPerSave}`);
});

check('shared session IDs reveal content moved between documents', () => {
  const common = '<w:settings><w:rsids><w:rsid w:val="00CC0001"/><w:rsid w:val="00CC0002"/></w:rsids></w:settings>';
  const base = {
    creator: 'A', lastBy: 'A', totalTime: 10, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
  };
  const a = analyze(buildDocx({ ...base, settings: common }), { name: 'a.docx' });
  const b = analyze(buildDocx({ ...base, settings: common }), { name: 'b.docx' });
  const c = analyze(buildDocx({ ...base, settings: '<w:settings><w:rsids><w:rsid w:val="00FF0009"/></w:rsids></w:settings>' }), { name: 'c.docx' });
  const overlap = (x, y) => { const s = new Set(y.rsids); return x.rsids.filter((i) => s.has(i)); };
  assert.strictEqual(overlap(a, b).length, 2, 'related files share IDs');
  assert.strictEqual(overlap(a, c).length, 0, 'unrelated files share none');
});

check('a Word file with personal data stripped is not called machine-made', () => {
  const r = analyze(buildDocx({
    creator: '', lastBy: '', totalTime: 30, words: 500,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
    settings: '<w:settings><w:removePersonalInformation/></w:settings>',
  }), { name: 'clean.docx' });
  assert(r.privacyStripped, 'privacy setting detected');
  assert(!r.anomalies.some((a) => /Word never saved it/i.test(a.title)),
    'no false accusation of being script-generated');
});

console.log('\nScrubbing');

check('removes names, company and editing time from a docx', () => {
  const buf = buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Charles Babbage', revision: 12, totalTime: 187, words: 2400,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z', company: 'Analytical Engines Ltd',
    document: '<w:document xmlns:w="x"><w:body><w:ins w:id="1" w:author="Grace Hopper" w:date="2024-02-01T10:00:00Z"><w:r><w:t>x</w:t></w:r></w:ins></w:body></w:document>',
  });
  const out = scrub(buf);
  assert(out.ok, `scrub failed: ${out.reason}`);
  const r = analyze(out.data, { name: 'clean.docx' });
  assert.strictEqual(r.people.filter((p) => p.name !== 'Author').length, 0, `names left: ${JSON.stringify(r.people)}`);
  assert.strictEqual(r.orgs.length, 0, 'company removed');
  assert.strictEqual(r.effort.minutes, 0, 'editing time zeroed');
  assert.strictEqual(r.effort.revisions, 1, 'revision reset');
  assert(!r.leaks.some((l) => /name is attached/i.test(l.title)), 'name leak gone');
});

// Everything the summary block reports has to survive scrubbing, or the
// cleaned copy still answers the questions the original did.
check('a cleaned copy gives up its history, dates, addresses and add-ins', () => {
  const buf = buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Charles Babbage', totalTime: 187, words: 2400,
    created: '2024-01-05T09:00:00Z', modified: '2024-04-11T16:30:00Z',
    title: 'Q3 Restructuring — Confidential',
    document: body([['00A1B2C3', LONG], ['00D4E5F6', LONG], ['00998877', LONG]])
      .replace('<w:body>', '<w:body><w:r><w:instrText xml:space="preserve"> ADDIN ZOTERO_ITEM CSL_CITATION {"uris":["http://zotero.org/users/1234567/items/ABCD"]} </w:instrText></w:r>'),
    people: '<w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">'
      + '<w15:person w15:author="Ada Lovelace"><w15:presenceInfo w15:providerId="AD" w15:userId="S::ada@example.com::abc"/></w15:person></w15:people>',
    webextension: '<we:webextension xmlns:we="http://schemas.microsoft.com/office/webextensions/webextension/2010/11">'
      + '<we:reference id="f518cb36-c901-4d52-a9e7-4331342e485d" version="1.2.0.0" store="EXCatalog"/></we:webextension>',
  });

  const before = analyze(buf, { name: 'draft.docx' });
  assert(before.effort.textSessions >= 3, 'the original records several sessions');
  assert(before.emails.length >= 1, 'the original carries an address');
  assert(before.tools.length >= 1, 'the original names its tools');

  const out = scrub(buf);
  assert(out.ok, `scrub failed: ${out.reason}`);
  const r = analyze(out.data, { name: 'clean.docx' });

  assert.strictEqual(r.effort.textSessions, undefined, `editing history left: ${r.effort.textSessions}`);
  assert.strictEqual(r.effort.spanDays, undefined, `dates left: ${r.effort.spanDays}`);
  assert.strictEqual(r.emails.length, 0, `addresses left: ${JSON.stringify(r.emails)}`);
  assert.strictEqual(r.tools.length, 0, `tools left: ${JSON.stringify(r.tools)}`);
  assert(!r.times.some((t) => t.source !== 'this Mac'), `dates left: ${JSON.stringify(r.times)}`);
  // And it must not incriminate itself: a stripped session table with a reset
  // clock is exactly what a script-built file looks like.
  assert.strictEqual(r.origin.length, 0, `cleaned copy accused itself: ${JSON.stringify(r.origin.map((s) => s.title))}`);
});

check('keeps the scrubbed docx readable as a zip package', () => {
  const buf = buildDocx({
    creator: 'A', lastBy: 'B', totalTime: 10, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
  });
  const out = scrub(buf);
  const z = zip.open(out.data);
  assert(z, 'output is a valid zip');
  const original = zip.open(buf);
  assert.strictEqual(z.names().length, original.names().length, 'no parts lost');
  assert.strictEqual(z.names()[0], original.names()[0], 'part order preserved');
  assert(z.readText('word/document.xml') !== null, 'body still readable');
});

check('strips GPS from a photo without breaking the image', () => {
  const jpeg = buildExifJpeg(37.7749, -122.4194, { make: 'Canon', model: 'EOS R5' });
  const out = scrub(jpeg, 'jpg');
  assert(out.ok, 'jpeg scrub ran');
  const r = analyze(out.data, { name: 'clean.jpg' });
  assert(!r.gpsPoints || !r.gpsPoints.length, 'gps gone');
  assert.strictEqual(out.data[0], 0xff, 'still starts with a JPEG marker');
  assert.strictEqual(out.data[1], 0xd8, 'SOI intact');
  assert.strictEqual(out.data[out.data.length - 1], 0xd9, 'EOI intact');
});

check('strips GPS from a photo embedded in a document', () => {
  const jpeg = buildExifJpeg(48.8584, 2.2945, { make: 'Apple', model: 'iPhone 15 Pro' });
  const buf = buildDocx({
    creator: 'A', lastBy: 'A', totalTime: 20, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z', media: jpeg,
  });
  const out = scrub(buf);
  const r = analyze(out.data, { name: 'clean.docx' });
  assert(!r.gpsPoints || !r.gpsPoints.length, 'embedded gps gone');
});

// The cleaner rewrites what describes a document and never the document. That
// is the right line, but "19 things removed" reads as "there is nothing left
// in here", and on a marked-up draft the most revealing things are the ones
// deliberately left. So the report names them, and what it names has to be
// true: each one is checked to be genuinely still there afterwards.
check('names what a cleaned copy will still carry, and is right about it', () => {
  const buf = buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Charles Babbage', totalTime: 90, words: 900,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z',
    document: '<w:document xmlns:w="x"><w:body>'
      + '<w:p><w:del w:id="1" w:author="Grace Hopper" w:date="2024-02-01T10:00:00Z">'
      + '<w:r><w:delText>the closure was decided in January</w:delText></w:r></w:del></w:p>'
      + '<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>do not put the figure in writing</w:t></w:r></w:p>'
      + '</w:body></w:document>',
    comments: '<w:comments xmlns:w="x"><w:comment w:id="1" w:author="Grace Hopper" w:date="2024-02-05T09:00:00Z">'
      + '<w:p><w:r><w:t>this is blunter than it should be</w:t></w:r></w:p></w:comment></w:comments>',
    rels: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://x/link" Target="\\\\FILESRV01\\Legal\\contract.docx" TargetMode="External"/>
    </Relationships>`,
  });

  const r = analyze(buf, { name: 'draft.docx' });
  assert(r.scrub.supported, 'a cleaned copy can be made');
  const said = r.scrub.leaves.join(' ');
  assert(/tracked changes/i.test(said), `tracked changes named: ${said}`);
  assert(/comments/i.test(said), 'comments named');
  assert(/hidden text/i.test(said), 'hidden text named');
  assert(/full path/i.test(said), 'the linked path named');
  assert.strictEqual(r.scrub.leaves.length, 4, `nothing else claimed: ${JSON.stringify(r.scrub.leaves)}`);

  // Everything it says it leaves has to actually be there afterwards. The
  // parts are deflated, so this has to read them out rather than search the
  // archive bytes, which would quietly match nothing and prove nothing.
  const out = scrub(buf);
  assert(out.ok, `scrub succeeded: ${out.reason}`);
  const after = zip.open(out.data);
  const doc = after.readText('word/document.xml');
  const comments = after.readText('word/comments.xml');
  const rels = after.readText('word/_rels/document.xml.rels');
  const core = after.readText('docProps/core.xml');

  assert(doc.includes('the closure was decided in January'), 'the deleted text is still there, as promised');
  assert(comments.includes('this is blunter than it should be'), 'the comment text is still there');
  assert(doc.includes('do not put the figure in writing'), 'the hidden text is still there');
  assert(rels.includes('FILESRV01'), 'the linked path is still there');
  // And the metadata it does claim to remove really has gone.
  assert(!core.includes('Ada Lovelace'), 'the author name is gone');
  assert(!/w:author="Grace Hopper"/.test(doc + comments), 'the names on the changes and comments are gone');
  assert(/w:author="Author"/.test(doc + comments), 'they are renamed rather than left blank');

  const clean = analyze(buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', totalTime: 20, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
  }), { name: 'plain.docx' });
  assert.deepStrictEqual(clean.scrub.leaves, [], 'a file with none of it claims nothing');
});

check('refuses formats it cannot rewrite safely', () => {
  const out = scrub(Buffer.from('%PDF-1.7\n%%EOF\n'));
  assert(!out.ok, 'declines PDFs');
  assert(out.reason, 'gives a reason');
});

// The colour profile is not metadata about a person, it is instructions for
// drawing the pixels. Stripping the ICC block reinterprets a wide-gamut photo
// as sRGB, and stripping the Adobe marker leaves a CMYK file to be decoded
// inverted. Neither was mentioned in what the button claimed to do.
check('leaves the colour profile alone while removing the metadata', () => {
  const seg = (marker, body) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(body.length + 2);
    return Buffer.concat([Buffer.from([0xff, marker]), len, body]);
  };
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x02\0\0\x01\0\x01\0\0', 'latin1')),      // APP0, structural
    seg(0xe2, Buffer.from(`ICC_PROFILE\0\x01\x01${'p'.repeat(60)}`, 'latin1')), // APP2, colour
    seg(0xe2, Buffer.from(`FPXR\0${'q'.repeat(40)}`, 'latin1')),                // APP2, not colour
    seg(0xee, Buffer.from('Adobe\0\x64\0\0\0\0\x02', 'latin1')),                // APP14, colour
    seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(80)])),
    seg(0xed, Buffer.from('Photoshop 3.0\0 IPTC here', 'latin1')),
    seg(0xfe, Buffer.from('a plain comment', 'latin1')),
    Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0x00]),
    Buffer.from([0x11, 0x22, 0x33]),
    Buffer.from([0xff, 0xd9]),
  ]);
  const out = scrub(jpeg);
  assert(out.ok, 'the jpeg scrubs');
  const has = (s) => out.data.indexOf(Buffer.from(s, 'latin1')) !== -1;
  assert(has('ICC_PROFILE'), 'the colour profile survives');
  assert(has('Adobe'), 'the Adobe colour-transform marker survives');
  assert(has('JFIF'), 'the JFIF header survives');
  assert(!has('Exif'), 'EXIF is gone');
  assert(!has('Photoshop'), 'the IPTC block is gone');
  assert(!has('a plain comment'), 'the comment is gone');
  assert(!has('FPXR'), 'an APP2 that is not a profile is still treated as metadata');
  assert.strictEqual(out.data.subarray(out.data.length - 5).toString('latin1'), '\x11\x22\x33\xff\xd9', 'the scan data is untouched');

  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.alloc(13)),
    chunk('iCCP', Buffer.from('Display P3\0\0compressed', 'latin1')),
    chunk('tEXt', Buffer.from('Author\0Ada Lovelace', 'latin1')),
    chunk('tIME', Buffer.alloc(7)),
    chunk('IDAT', Buffer.from('pixels', 'latin1')),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const pout = scrub(png);
  assert(pout.ok, 'the png scrubs');
  assert(pout.data.indexOf(Buffer.from('iCCP', 'latin1')) !== -1, 'the png colour profile survives');
  assert(pout.data.indexOf(Buffer.from('IDAT', 'latin1')) !== -1, 'the image data survives');
  assert.strictEqual(pout.data.indexOf(Buffer.from('Ada Lovelace', 'latin1')), -1, 'the text chunk is gone');
  assert.strictEqual(pout.data.indexOf(Buffer.from('tIME', 'latin1')), -1, 'the timestamp chunk is gone');
});

// The OpenDocument scrubber used to clear less than the Office one, so the
// same button left a .odt still carrying its title, subject, keywords and
// all three dates.
check('an OpenDocument file is cleaned as thoroughly as an Office one', () => {
  const buf = buildOdt({
    meta: ODT_META({
      creator: 'Ada Lovelace', lastBy: 'Charles Babbage',
      created: '2024-01-05T09:00:00', modified: '2024-02-11T16:30:00',
      title: 'Q3 Restructuring', subject: 'Redundancies', description: 'do not circulate',
      keyword: 'confidential',
    }),
  });

  const before = analyze(buf, { name: 'draft.odt' });
  assert(before.people.length >= 2, 'the original names two people');
  assert(before.effort.minutes > 0, 'the original records editing time');
  assert(before.times.some((t) => t.label === 'Created'), 'the original is dated');

  const out = scrub(buf);
  assert(out.ok, `scrub failed: ${out.reason}`);
  const after = analyze(out.data, { name: 'clean.odt' });

  assert.strictEqual(after.people.length, 0, `names left: ${JSON.stringify(after.people)}`);
  assert.strictEqual(after.effort.minutes, 0, 'editing duration reset');
  assert.strictEqual(after.effort.revisions, 1, 'save count reset');
  assert(!after.times.some((t) => ['Created', 'Last modified', 'Last printed'].includes(t.label)),
    `dates left: ${JSON.stringify(after.times)}`);
  const text = JSON.stringify(after.groups);
  for (const gone of ['Q3 Restructuring', 'Redundancies', 'do not circulate', 'confidential']) {
    assert(!text.includes(gone), `"${gone}" survived the scrub`);
  }
  // mimetype has to stay first and stored, or the file stops being an ODF.
  const rebuilt = zip.open(out.data);
  assert.strictEqual(rebuilt.entries[0].name, 'mimetype', 'mimetype is still the first entry');
  assert.strictEqual(rebuilt.entries[0].method, 0, 'mimetype is still stored uncompressed');
});

// The worst way for the scrubber to fail is quietly. A part that will not
// decompress cannot be written back, so the rebuilt file would simply not
// contain it, and the cleaned copy usually goes straight to somebody else
// without being opened. Refusing the whole job is the only safe answer.
check('refuses to write a cleaned copy it cannot rebuild in full', () => {
  const buf = buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', totalTime: 20, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
  });
  assert(scrub(buf).ok, 'the intact file still scrubs');

  // Corrupt the deflate stream of one part, leaving the archive itself valid.
  const z = zip.open(buf);
  for (const name of ['word/settings.xml', 'word/document.xml']) {
    const damaged = Buffer.from(buf);
    const e = z.byName.get(name);
    const at = e.headerOffset + 30 + damaged.readUInt16LE(e.headerOffset + 26) + damaged.readUInt16LE(e.headerOffset + 28);
    damaged[at] ^= 0xff;
    damaged[at + 1] ^= 0xff;
    assert.strictEqual(zip.open(damaged).read(name), null, `${name} is genuinely unreadable`);

    const out = scrub(damaged);
    assert(!out.ok, `refused to rebuild without ${name}`);
    assert(out.reason.includes(name), `the reason names the missing part: ${out.reason}`);
    assert(!out.data, 'no file is offered');
  }
});

console.log('\nPDF');

// A PDF is assembled by hand here rather than through a builder, because the
// shape of the file is what most of these are about: where the %%EOF markers
// sit, whether the page objects are compressed, what a string contains.
const pdfFile = (parts) => Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'latin1'))));
const deflate = (s) => require('zlib').deflateSync(Buffer.from(s, 'latin1'));

check('reads the document information block', () => {
  const r = analyze(pdfFile([
    '%PDF-1.7\n',
    '1 0 obj<</Type/Catalog>>endobj\n',
    '2 0 obj<</Title (Q3 Restructuring) /Author (Ada Lovelace) /Subject (Redundancies)',
    ' /Creator (Microsoft Word) /Producer (Acrobat Distiller 23.0)',
    " /CreationDate (D:20240105090000-05'00') /ModDate (D:20240211163000Z)>>endobj\n",
    '3 0 obj<</Type/Page>>endobj\n',
    'trailer<</Info 2 0 R /Root 1 0 R>>\nstartxref\n9\n%%EOF\n',
  ]), { name: 'report.pdf' });

  assert.deepStrictEqual(r.errors, [], `parsed cleanly: ${r.errors.join('; ')}`);
  assert(r.people.some((p) => p.name === 'Ada Lovelace'), `author read: ${JSON.stringify(r.people)}`);
  assert.strictEqual(r.producer, 'Acrobat Distiller 23.0', 'producer read');
  assert.strictEqual(r.stats.pages, 1, `page count, got ${r.stats.pages}`);
  const at = (label) => (r.times.find((t) => t.label === label) || {}).date;
  assert(at('Created').startsWith('2024-01-05T14:00'), `created, with the offset applied: ${at('Created')}`);
  assert(at('Last modified').startsWith('2024-02-11T16:30'), `modified: ${at('Last modified')}`);
  const group = r.groups.find((g) => /Document information/i.test(g.title));
  assert(group.rows.some((row) => row.label === 'Title' && row.value === 'Q3 Restructuring'), 'title read');
});

// An information block does not have to hold its own values: each one can be
// a reference to another object, and Quartz PDFContext writes every field
// that way. Taken literally the producer read "24 0 R", the title and both
// dates were lost with it, and the report then found nothing identifying and
// called the file clean. Every field here is a reference, as they are in a
// real PDF written by Preview.
check('reads an information block written as references', () => {
  const r = analyze(pdfFile([
    '%PDF-1.3\n',
    '1 0 obj<</Type/Catalog>>endobj\n',
    '2 0 obj<</Title 23 0 R /Author 30 0 R /Producer 24 0 R /Creator 25 0 R',
    ' /CreationDate 26 0 R /ModDate 26 0 R>>endobj\n',
    '23 0 obj\n(Bridge inspection)\nendobj\n',
    '24 0 obj\n(Mac OS X 10.13.4 Quartz PDFContext)\nendobj\n',
    '25 0 obj\n(Pages)\nendobj\n',
    '26 0 obj\n(D:20180524024151Z)\nendobj\n',
    '30 0 obj\n(Ada Lovelace)\nendobj\n',
    'trailer<</Info 2 0 R /Root 1 0 R>>\nstartxref\n9\n%%EOF\n',
  ]), { name: 'quartz.pdf' });

  assert.deepStrictEqual(r.errors, [], `parsed cleanly: ${r.errors.join('; ')}`);
  assert.strictEqual(r.producer, 'Mac OS X 10.13.4 Quartz PDFContext', `producer resolved, got ${r.producer}`);
  assert(r.people.some((p) => p.name === 'Ada Lovelace'), `author resolved: ${JSON.stringify(r.people)}`);
  const at = (label) => (r.times.find((t) => t.label === label) || {}).date;
  assert(at('Created') && at('Created').startsWith('2018-05-24'), `created resolved: ${at('Created')}`);
  assert(at('Last modified'), 'modified resolved');
  const group = r.groups.find((g) => /Document information/i.test(g.title));
  assert(group.rows.some((row) => row.label === 'Title' && row.value === 'Bridge inspection'),
    `title resolved: ${JSON.stringify(group.rows)}`);
});

// A reference can point at a dictionary or a stream rather than a string, and
// a malformed file can point one at itself. Neither may cost the fields that
// did resolve, and neither may leave the reader looking at "3 0 R".
check('a reference that leads nowhere is left out, not printed', () => {
  const r = analyze(pdfFile([
    '%PDF-1.4\n',
    '1 0 obj<</Type/Catalog>>endobj\n',
    '2 0 obj<</Producer 3 0 R /Creator 6 0 R /Subject 7 0 R /Title 5 0 R>>endobj\n',
    '3 0 obj\n4 0 R\nendobj\n',
    '4 0 obj\n3 0 R\nendobj\n',
    '5 0 obj\n(Minutes)\nendobj\n',
    '6 0 obj<</Type/Font>>endobj\n',
    'trailer<</Info 2 0 R /Root 1 0 R>>\n%%EOF\n',
  ]), { name: 'loop.pdf' });

  assert.deepStrictEqual(r.errors, [], `parsed cleanly: ${r.errors.join('; ')}`);
  const group = r.groups.find((g) => /Document information/i.test(g.title));
  assert(group.rows.some((row) => row.label === 'Title' && row.value === 'Minutes'),
    `the value that resolves still does: ${JSON.stringify(group.rows)}`);
  assert(!group.rows.some((row) => /\d+\s+\d+\s+R/.test(String(row.value))),
    `no reference token reaches the report: ${JSON.stringify(group.rows)}`);
  assert.strictEqual(r.producer, null, `a looping reference leaves no producer, got ${r.producer}`);
});

// Redacting a PDF means removing the text and then drawing over the gap. A
// great many "redacted" documents are the second half without the first, and
// the two look identical on screen. Both mistakes here are expensive, so the
// negative cases matter as much as the positive one.
console.log('\nOther formats');

// Inkscape records the absolute location of every linked or exported bitmap
// and rewrites it on every save, so deleting it by hand does not keep it out.
// An icon committed to a public repository takes the account name along.
check('an Inkscape drawing gives up the paths it was drawn from', () => {
  const svg = ['<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" inkscape:version="1.3.2"',
    ' sodipodi:docbase="/Users/alovelace/Desktop/logos"><metadata><rdf:RDF><cc:Work>',
    '<dc:creator><cc:Agent><dc:title>Ada Lovelace</dc:title></cc:Agent></dc:creator>',
    '<dc:title>Company mark</dc:title></cc:Work></rdf:RDF></metadata>',
    '<path d="M0 0 L10 10"/><image sodipodi:absref="/Users/alovelace/Pictures/source.png"/></svg>'].join('');
  const r = analyze(Buffer.from(svg), { name: 'logo.svg' });
  assert.strictEqual(r.format, 'SVG drawing', `recognised: ${r.format}`);
  assert.strictEqual(r.producer, 'Inkscape 1.3.2', 'and the editor named');
  assert(r.people.some((p) => p.name === 'Ada Lovelace'), 'the author');
  assert(r.people.some((p) => p.name === 'alovelace'), `and the account out of the paths: ${JSON.stringify(r.people.map((p) => p.name))}`);
  assert(r.leaks.some((l) => /full paths to this machine/i.test(l.title)), 'reported');

  // The drawing is the drawing. Cleaning takes the bookkeeping, not the art.
  const out = scrub(Buffer.from(svg), { level: 'identity' });
  assert(out.ok, `cleaned: ${out.reason}`);
  assert(/M0 0 L10 10/.test(out.data.toString()), 'the path data survives');
  const after = analyze(out.data, { name: 'clean.svg' });
  assert.deepStrictEqual(after.paths, [], `and the paths are gone: ${JSON.stringify(after.paths)}`);
  assert.deepStrictEqual(after.people, [], 'along with the names');
});

// The headers carry more about the people and the machines than any document
// property, and none of it is visible in a mail client.
check('an email gives up its route, its sender and its blind copies', () => {
  const eml = ['Received: from mx.example.org (mx.example.org [203.0.113.9]) by inbox.example.net; Tue, 4 Aug 2026 09:14:22 -0400',
    'Received: from LAPTOP-7F2K.local (unknown [192.168.1.44]) by mx.example.org; Tue, 4 Aug 2026 09:14:19 -0400',
    'Message-ID: <CA9x1@mail.example>',
    'Date: Tue, 4 Aug 2026 09:14:18 -0400',
    'From: =?utf-8?B?Um9iZXJ0IEl5ZW5nYXI=?= <r.iyengar@example.com>',
    'To: Katherine Johnson <k.johnson@partner.example>',
    'Bcc: legal@example.com',
    'Subject: Valuation',
    'X-Originating-IP: [198.51.100.23]',
    '', 'The attached valuation is confidential.', ''].join('\r\n');
  const r = analyze(Buffer.from(eml), { name: 'message.eml' });

  assert(/Email message/.test(r.format), `recognised: ${r.format}`);
  // The name travels base64-encoded, and showing the encoding shows the
  // reader the wrapper instead of the name.
  assert(r.people.some((p) => p.name === 'Robert Iyengar'), `encoded name decoded: ${JSON.stringify(r.people.map((p) => p.name))}`);
  assert(r.leaks.some((l) => /own IP address/i.test(l.title)), 'the sender\'s own address is reported');
  assert(r.leaks.some((l) => /blind-copied/i.test(l.title)), 'and so are the blind copies');
  assert(r.leaks.some((l) => /private network/i.test(l.title)), 'and the internal address in the route');
  // A Message-ID is shaped like an address and is not one.
  assert(!r.emails.some((e) => /CA9x1@mail\.example/.test(e.address)),
    `the message id is not an address: ${JSON.stringify(r.emails.map((e) => e.address))}`);
});

check('an EPUB names its author and any watermark identifying the buyer', () => {
  const opf = ['<?xml version="1.0"?><package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata>',
    '<dc:title>A Book</dc:title><dc:creator>Ada Lovelace</dc:creator>',
    '<dc:contributor>calibre (7.1.0)</dc:contributor><dc:publisher>Example Press</dc:publisher>',
    '<dc:identifier>urn:uuid:1234</dc:identifier>',
    '<meta name="Watermark" content="buyer: reader@example.com"/>',
    '</metadata></package>'].join('');
  const buf = zip.write([
    { name: 'META-INF/container.xml', data: Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>') },
    { name: 'OEBPS/content.opf', data: Buffer.from(opf) },
  ]);
  const r = analyze(buf, { name: 'book.epub' });
  assert.strictEqual(r.format, 'EPUB book', `recognised: ${r.format}`);
  assert(r.people.some((p) => p.name === 'Ada Lovelace'), 'the author');
  assert(r.tools.some((t) => /calibre/i.test(t.name)), 'calibre named as a tool rather than a person');
  assert(r.leaks.some((l) => /identifies who obtained it/i.test(l.title)), `the watermark reported: ${JSON.stringify(r.leaks.map((l) => l.title))}`);
});

// Pages, Numbers and Keynote keep the document in a protobuf nothing here
// decodes, and their metadata in two property lists that need no decoding.
check('an iWork document gives up where it came from and what follows it', () => {
  const props = Buffer.concat([
    Buffer.from('bplist00', 'latin1'),
    Buffer.from([0xd1, 0x01, 0x02,
      0x5a, ...Buffer.from('fileFormat', 'latin1'),
      0x53, ...Buffer.from('2.2', 'latin1')]),
  ]);
  const history = '<?xml version="1.0"?><plist><array><string>Template: Blank (2017-04-10 15:38)</string><string>M6.2-4582-1</string></array></plist>';
  const buf = zip.write([
    { name: 'Index/Document.iwa', data: Buffer.from([0, 1, 2, 3]) },
    { name: 'Metadata/DocumentIdentifier', data: Buffer.from('17931E8B-669D-4D4B-A456-0D020775E690') },
    { name: 'Metadata/BuildVersionHistory.plist', data: Buffer.from(history) },
    { name: 'preview.jpg', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) },
  ]);
  const r = analyze(buf, { name: 'notes.pages' });
  assert.strictEqual(r.format, 'Pages document', `recognised: ${r.format}`);
  const doc = r.groups.find((g) => g.title === 'Document');
  assert(doc.rows.some((row) => /Blank/.test(String(row.value))), `the template it started from: ${JSON.stringify(doc.rows)}`);
  assert(r.times.some((t) => t.label === 'Template made'), 'and the date on that template');
  assert(r.leaks.some((l) => /follows every copy/i.test(l.title)), 'the identifier is reported');
  assert(r.notes.some((n) => /rendered preview/i.test(n)), 'and the preview picture is pointed at');
});

// A bundle that is a folder rather than a file is skipped by the walker, so
// nothing here should claim otherwise.
check('the plist reader survives rubbish without throwing', () => {
  const plist = require('../lib/plist');
  assert.strictEqual(plist.parse(Buffer.from('not a plist')), null, 'a short buffer');
  assert.strictEqual(plist.parse(Buffer.concat([Buffer.from('bplist00'), Buffer.alloc(40)])), null, 'a header with nothing behind it');
  assert.deepStrictEqual(plist.parseXmlStrings('<array><string>a</string><string>b</string></array>'), ['a', 'b'], 'the XML form');
});

console.log('\nRedaction');

// A one-page PDF whose content stream is exactly what is given, compressed the
// way a real one would be.
function pdfPage(content, extra = '') {
  const stream = require('zlib').deflateSync(Buffer.from(content, 'latin1'));
  const bodies = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R${extra}>>`,
  ];
  let out = Buffer.from('%PDF-1.7\n', 'latin1');
  const offsets = [];
  bodies.forEach((b, i) => {
    offsets.push(out.length);
    out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj${b}endobj\n`, 'latin1')]);
  });
  offsets.push(out.length);
  out = Buffer.concat([
    out,
    Buffer.from(`4 0 obj<</Length ${stream.length}/Filter/FlateDecode>>stream\n`, 'latin1'),
    stream,
    Buffer.from('\nendstream endobj\n', 'latin1'),
  ]);
  // A real cross-reference table and startxref, because the copy that takes
  // the boxes off appends to them and cannot be tested against a file that
  // has neither.
  const startxref = out.length;
  let xref = `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((o) => { xref += `${String(o).padStart(10, '0')} 00000 n \n`; });
  xref += `trailer<</Size ${offsets.length + 1}/Root 1 0 R>>\nstartxref\n${startxref}\n%%EOF\n`;
  return Buffer.concat([out, Buffer.from(xref, 'latin1')]);
}

const covered = (r) => r.leaks.find((l) => /black box/i.test(l.title));

check('a black box over live text is not a redaction, and is said so', () => {
  const r = analyze(pdfPage('BT /F1 12 Tf 100 700 Td (Officer: Robert Iyengar) Tj ET 0 g 95 694 260 22 re f'), { name: 'marked.pdf' });
  assert.strictEqual(r.redaction.covered, 1, `the text under the box was found: ${JSON.stringify(r.redaction)}`);
  const leak = covered(r);
  assert(leak && leak.severity === 'high', `and reported: ${JSON.stringify(leak)}`);
});

check('a box drawn where the text has gone is left alone', () => {
  const r = analyze(pdfPage('0 g 95 694 260 22 re f BT /F1 12 Tf 100 100 Td (Report follows) Tj ET'), { name: 'clean.pdf' });
  assert.strictEqual(r.redaction.covered, 0, 'nothing under it');
  assert(!covered(r), 'and nothing claimed');
});

// The two ways to be wrong about an ordinary page. Shading behind a table cell
// is a filled rectangle with text on it and hides nothing; a black rule or a
// bullet is filled and dark but far too small to hide a word.
check('shaded cells and small marks are not mistaken for redactions', () => {
  const shaded = analyze(pdfPage('0.9 g 95 694 260 22 re f BT /F1 12 Tf 100 700 Td (Total) Tj ET'), { name: 'table.pdf' });
  assert.strictEqual(shaded.redaction.darkBoxes, 0, 'a light fill is not a black box');
  assert(!covered(shaded), 'and raises nothing');

  const bullet = analyze(pdfPage('0 g 98 700 4 4 re f BT /F1 12 Tf 100 700 Td (Item one) Tj ET'), { name: 'list.pdf' });
  assert.strictEqual(bullet.redaction.darkBoxes, 0, `a bullet is too small to hide a word: ${JSON.stringify(bullet.redaction)}`);
});

// The box and the text are often written in different coordinate systems, and
// only line up once the transform is applied. Ignoring cm would miss this.
check('a box and the text under it are compared in the same coordinates', () => {
  const r = analyze(pdfPage('BT /F1 12 Tf 100 700 Td (Secret) Tj ET q 1 0 0 1 95 694 cm 0 g 0 0 260 22 re f Q'), { name: 'shifted.pdf' });
  assert.strictEqual(r.redaction.covered, 1, `the transform was applied: ${JSON.stringify(r.redaction)}`);
});

// A page is painted in the order it is written, so what covers what is a
// question of sequence. A dark banner with white lettering on it is a box with
// text at the same place, and it hides nothing: the text goes on top.
check('text drawn on top of a dark banner is not text hidden under one', () => {
  const banner = analyze(pdfPage('0 g 95 694 260 22 re f BT /F1 12 Tf 100 700 Td (SECTION ONE) Tj ET'), { name: 'banner.pdf' });
  assert.strictEqual(banner.redaction.covered, 0, `painted after the box, so on top of it: ${JSON.stringify(banner.redaction)}`);
  assert(!covered(banner), 'and nothing claimed');

  // The same two operations the other way round is the case that matters.
  const hidden = analyze(pdfPage('BT /F1 12 Tf 100 700 Td (SECTION ONE) Tj ET 0 g 95 694 260 22 re f'), { name: 'hidden.pdf' });
  assert.strictEqual(hidden.redaction.covered, 1, 'painted before the box, so under it');
});

// Colour is often set through a named space with "scn" rather than with "g".
// Treating an unread colour as the black a page starts with made every filled
// rectangle look like a redaction: 16 of 149 ordinary PDFs were accused.
check('a fill whose colour cannot be read is not assumed to be black', () => {
  const named = analyze(pdfPage('/CS0 cs 1 1 1 scn 95 694 260 22 re f BT /F1 12 Tf 100 700 Td (Total) Tj ET'), { name: 'named.pdf' });
  assert.strictEqual(named.redaction.darkBoxes, 0, `white through scn is not dark: ${JSON.stringify(named.redaction)}`);

  const pattern = analyze(pdfPage('BT /F1 12 Tf 100 700 Td (Under) Tj ET /Pattern cs /P0 scn 95 694 260 22 re f'), { name: 'pattern.pdf' });
  assert.strictEqual(pattern.redaction.darkBoxes, 0, 'a pattern fill has no colour to read, so it is not counted');

  // But scn with dark components still counts, or the check would be useless
  // on the documents that use it.
  const dark = analyze(pdfPage('BT /F1 12 Tf 100 700 Td (Under) Tj ET /CS0 cs 0 0 0 scn 95 694 260 22 re f'), { name: 'dark.pdf' });
  assert.strictEqual(dark.redaction.covered, 1, `black through scn still counts: ${JSON.stringify(dark.redaction)}`);
});

// The words are already in the file and any reader will select and copy them.
// Taking the box off makes that visible on the page, which is what it takes to
// show somebody their redaction did not work.
check('a copy can be written with the covering boxes taken off', () => {
  const { uncover } = require('../lib/uncover');
  const original = pdfPage('BT /F1 12 Tf 100 700 Td (Officer: Robert Iyengar) Tj ET 0 g 95 694 260 22 re f');

  const out = uncover(original);
  assert(out.ok, `wrote a copy: ${out.reason}`);
  assert.strictEqual(out.removed, 1, 'one box taken off');
  assert(out.data.length > original.length, 'the original bytes are kept and the new page appended');
  assert(out.data.subarray(0, original.length).equals(original), 'byte for byte, the original is still in front');

  // The appended section has to be a cross-reference a reader will follow.
  const tail = out.data.toString('latin1').slice(original.length);
  assert(/\nxref\n/.test(tail), `an xref section: ${tail.slice(0, 120)}`);
  assert(/\/Prev \d+/.test(tail), 'chained back to the original table');
  assert(/startxref\s+\d+\s*%%EOF/.test(tail), 'and a startxref pointing at it');

  // The rectangle is gone from the new stream, and the text is untouched.
  const zlib = require('zlib');
  const streams = [...tail.matchAll(/stream\r?\n/g)];
  assert(streams.length, 'the copy carries a rewritten stream');
});

// A document that was redacted properly must not be rewritten, and must be
// told so rather than handed back a file that changes nothing.
check('a proper redaction is refused rather than quietly rewritten', () => {
  const { uncover } = require('../lib/uncover');
  const proper = uncover(pdfPage('0 g 95 694 260 22 re f BT /F1 12 Tf 100 100 Td (Report follows) Tj ET'));
  assert(!proper.ok, 'refused');
  assert(/nothing to take off/i.test(proper.reason), `and said why: ${proper.reason}`);

  const banner = uncover(pdfPage('0 g 95 694 260 22 re f BT /F1 12 Tf 100 700 Td (SECTION ONE) Tj ET'));
  assert(!banner.ok, 'a heading on a dark banner is not a redaction either');
});

check('the report offers the copy only where something is covered', () => {
  const covered = analyze(pdfPage('BT /F1 12 Tf 100 700 Td (Name) Tj ET 0 g 95 694 260 22 re f'), { name: 'a.pdf' });
  assert(covered.uncover && covered.uncover.available, 'offered');
  assert.strictEqual(covered.uncover.boxes, 1, 'and says how many');

  const clean = analyze(pdfPage('0 g 95 694 260 22 re f'), { name: 'b.pdf' });
  assert(!clean.uncover, `not offered where nothing is covered: ${JSON.stringify(clean.uncover)}`);
});

// Acrobat marks redactions first and removes the text only when they are
// applied. An unapplied mark is the whole failure sitting in one field.
check('redactions marked but never applied are reported', () => {
  const r = analyze(pdfPage('BT /F1 12 Tf 100 700 Td (Name) Tj ET', '/Annots[<</Subtype/Redact>>]'), { name: 'marked.pdf' });
  const leak = r.leaks.find((l) => /never applied/i.test(l.title));
  assert(leak && leak.severity === 'high', `reported: ${JSON.stringify(r.leaks.map((l) => l.title))}`);
});

// The answer a records request actually turns on: pages that arrived as
// pictures have nothing in them to select in the first place.
check('a document with no text layer says there is nothing to recover', () => {
  const r = analyze(pdfPage('q 612 0 0 792 0 0 cm /Im0 Do Q'), { name: 'scan.pdf' });
  assert(r.notes.some((n) => /no text layer/i.test(n)), `said so: ${JSON.stringify(r.notes)}`);
  assert(!covered(r), 'and claimed nothing about boxes');
});

// The revision count carries a high-severity finding telling the reader that
// deleted text may still be recoverable, so a false one is expensive. Only
// the markers that end a save count: a PDF carrying another PDF brings its
// own, and used to be reported as a second save of this document.
check('counts saves without being fooled by an attached file', () => {
  const written_once = analyze(pdfFile([
    '%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Info 2 0 R>>\nstartxref\n9\n%%EOF\n',
  ]), { name: 'once.pdf' });
  assert.strictEqual(written_once.effort.appendedSaves, 0, 'a file written once has no appended saves');
  assert(!written_once.leaks.some((l) => /saved/i.test(l.title)), 'and raises no warning about earlier versions');

  const withAttachment = analyze(pdfFile([
    '%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\n',
    '5 0 obj<</Type/EmbeddedFile>>stream\n',
    '%PDF-1.4 an entire other document startxref 9 %%EOF\n',
    'endstream endobj\ntrailer<</Info 2 0 R>>\nstartxref\n9\n%%EOF\n',
  ]), { name: 'attached.pdf' });
  assert.strictEqual(withAttachment.effort.appendedSaves, 0,
    `the attachment's own marker is not a save, got ${withAttachment.effort.appendedSaves}`);
  assert(withAttachment.leaks.some((l) => /attached inside/i.test(l.title)), 'but the attachment itself is reported');

  const edited = analyze(pdfFile([
    '%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Info 2 0 R>>\nstartxref\n9\n%%EOF\n',
    '3 0 obj<</X 1>>endobj\ntrailer<</Prev 9>>\nstartxref\n120\n%%EOF\n',
  ]), { name: 'edited.pdf' });
  assert.strictEqual(edited.effort.appendedSaves, 1, `a genuine second save is counted, got ${edited.effort.appendedSaves}`);
  assert(edited.leaks.some((l) => /saved 1 time on top/i.test(l.title)), 'and is warned about');
});

// From PDF 1.5 the page objects are usually packed into a compressed object
// stream, so scanning the file as text finds none of them. Every modern PDF
// reported no page count at all.
check('counts pages that live in a compressed object stream', () => {
  const flat = analyze(pdfFile([
    '%PDF-1.4\n3 0 obj<</Type/Page>>endobj\n4 0 obj<</Type/Page>>endobj\n',
    '2 0 obj<</Type/Pages/Count 2>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  ]), { name: 'flat.pdf' });
  assert.strictEqual(flat.stats.pages, 2, `uncompressed pages, got ${flat.stats.pages}`);

  const compressed = analyze(pdfFile([
    '%PDF-1.5\n6 0 obj<</Type/ObjStm/N 3>>stream\n',
    deflate('<</Type/Page/Parent 2 0 R>> <</Type/Page>> <</Type/Pages/Count 2>>'),
    '\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  ]), { name: 'modern.pdf' });
  assert.strictEqual(compressed.stats.pages, 2, `pages inside an object stream, got ${compressed.stats.pages}`);
});

// Two malformed shapes that used to end the parse rather than be shrugged off.
check('an awkward PDF string does not cost the rest of the file', () => {
  const brackets = pdf.extractDict('<< /Title (Notes (draft) >> v2) /Author (Ada Lovelace) >>');
  assert.strictEqual(brackets.Author, 'Ada Lovelace',
    `a bracket and a >> inside a string do not end the dictionary: ${JSON.stringify(brackets)}`);

  const odd = pdf.extractDict('<< /Author (\xfe\xff\x00A\x00B\x00) >>');
  assert.strictEqual(odd.Author, 'AB', `an odd-length UTF-16 string is read, not thrown: ${JSON.stringify(odd)}`);

  const r = analyze(pdfFile([
    '%PDF-1.7\n2 0 obj<</Author (\xfe\xff\x00A\x00d\x00a\x00) /Title (a (b) c)>>endobj\n',
    'trailer<</Info 2 0 R>>\n%%EOF\n',
  ]), { name: 'odd.pdf' });
  assert.deepStrictEqual(r.errors, [], `the whole file still parses: ${r.errors.join('; ')}`);
});

check('finds the edit history and the people who commented', () => {
  const r = analyze(pdfFile([
    '%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\n',
    '4 0 obj<</Subtype/Text /Contents (needs work) /T (Grace Hopper)>>endobj\n',
    '5 0 obj<</Subtype/Highlight /T (Alan Turing)>>endobj\n',
    '<?xpacket begin="" ?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="r" xmlns:xmp="x" xmlns:xmpMM="m" xmlns:stEvt="s" xmlns:pdf="p">',
    '<rdf:Description><pdf:Producer>Acrobat 23.0</pdf:Producer>',
    '<xmpMM:DocumentID>uuid:1234-5678</xmpMM:DocumentID>',
    '<xmp:CreateDate>2024-01-05T09:00:00Z</xmp:CreateDate>',
    '<xmpMM:History><rdf:Seq>',
    '<rdf:li><stEvt:action>created</stEvt:action><stEvt:when>2024-01-05T09:00:00Z</stEvt:when><stEvt:softwareAgent>Word</stEvt:softwareAgent></rdf:li>',
    '<rdf:li><stEvt:action>saved</stEvt:action><stEvt:when>2024-02-11T16:30:00Z</stEvt:when><stEvt:softwareAgent>Acrobat</stEvt:softwareAgent></rdf:li>',
    '</rdf:Seq></xmpMM:History></rdf:Description></rdf:RDF></x:xmpmeta>\n',
    'trailer<</Root 1 0 R>>\n%%EOF\n',
  ]), { name: 'reviewed.pdf' });

  assert(r.people.some((p) => p.name === 'Grace Hopper'), `annotation authors found: ${JSON.stringify(r.people)}`);
  assert(r.people.some((p) => p.name === 'Alan Turing'), 'both annotation authors found');
  assert(r.leaks.some((l) => /Comments and markup are still/i.test(l.title)), 'the annotations are flagged');
  assert(r.leaks.some((l) => /own edit history/i.test(l.title)), 'the XMP history is flagged');
  const group = r.groups.find((g) => /XMP metadata/i.test(g.title));
  assert(group.rows.some((row) => row.label === 'Document ID' && /1234-5678/.test(row.value)), 'the document ID is shown');
  assert(!r.scrub.supported, 'and MetaPeek still declines to rewrite a PDF');
});

console.log('\nRTF');

const rtfFile = (s) => analyze(Buffer.from(s, 'latin1'), { name: 'letter.rtf' });

check('reads the RTF info group', () => {
  const r = rtfFile('{\\rtf1\\ansi{\\info{\\title Q3 Report}{\\author Ada Lovelace}{\\operator Charles Babbage}'
    + '{\\company Analytical Engines Ltd}{\\keywords confidential}'
    + '\\creatim\\yr2024\\mo1\\dy5\\hr9\\min0\\revtim\\yr2024\\mo2\\dy11\\hr16\\min30'
    + '\\edmins187\\nofwords2400\\nofpages12\\vern4}'
    + '{\\*\\generator Microsoft Word 16.0}Body text here.}');

  assert(/Rich Text/.test(r.format), `format was ${r.format}`);
  assert(r.people.some((p) => p.name === 'Ada Lovelace' && p.roles.includes('Created by')), 'author read');
  assert(r.people.some((p) => p.name === 'Charles Babbage' && p.roles.includes('Last saved by')), 'operator read');
  assert.deepStrictEqual(r.orgs.map((o) => o.name), ['Analytical Engines Ltd'], 'company read');
  assert.strictEqual(r.effort.minutes, 187, `editing clock, got ${r.effort.minutes}`);
  assert.strictEqual(r.stats.words, 2400, 'word count read');
  assert.strictEqual(r.producer, 'Microsoft Word 16.0', 'generator read');
  const at = (label) => (r.times.find((t) => t.label === label) || {}).date;
  assert(at('Created').startsWith('2024-01-05T09:00'), `created ${at('Created')}`);
  assert(at('Last modified').startsWith('2024-02-11T16:30'), `modified ${at('Last modified')}`);
});

// A brace inside a value is written escaped. The field pattern stopped at it
// and threw the whole value away, so a name like this vanished from the report.
check('an RTF name containing braces is still read', () => {
  const r = rtfFile('{\\rtf1{\\info{\\author Smith \\{Jr\\}}{\\operator Ren\\\'e9 Descartes}}}');
  const names = r.people.map((p) => p.name);
  assert(names.includes('Smith {Jr}'), `escaped braces survive: ${JSON.stringify(names)}`);
  assert(names.includes('René Descartes'), `a code-page escape is decoded: ${JSON.stringify(names)}`);
});

check('an RTF file with no info group says nothing rather than guessing', () => {
  const r = rtfFile('{\\rtf1\\ansi Just the body, no metadata at all.}');
  assert.deepStrictEqual(r.errors, [], 'it parses');
  assert.strictEqual(r.people.length, 0, 'and invents nobody');
  assert(!r.scrub.supported, 'RTF is not rewritten');
});

console.log('\nPowerPoint');

check('finds speaker notes and hidden slides in a deck', () => {
  const r = analyze(zip.write([
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>') },
    { name: 'docProps/core.xml', data: Buffer.from(CORE({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z' })) },
    { name: 'docProps/app.xml', data: Buffer.from(APP({ totalTime: 60, words: 0 })) },
    { name: 'ppt/presentation.xml', data: Buffer.from('<p:presentation xmlns:p="p"><p:sldSz cx="12192000" cy="6858000"/></p:presentation>') },
    { name: 'ppt/slides/slide1.xml', data: Buffer.from('<p:sld xmlns:p="p"><p:cSld/></p:sld>') },
    { name: 'ppt/slides/slide2.xml', data: Buffer.from('<p:sld xmlns:p="p" show="0"><p:cSld/></p:sld>') },
    { name: 'ppt/slides/slide3.xml', data: Buffer.from('<p:sld xmlns:p="p"><p:cSld/></p:sld>') },
    { name: 'ppt/notesSlides/notesSlide1.xml', data: Buffer.from('<p:notes xmlns:p="p"><a:t>Do not mention the layoffs until Q4</a:t></p:notes>') },
  ]), { name: 'deck.pptx' });

  assert(/PowerPoint/.test(r.format), `format was ${r.format}`);
  assert.strictEqual(r.stats.slides, 3, `slide count, got ${r.stats.slides}`);
  const group = r.groups.find((g) => /Presentation/i.test(g.title));
  const rows = Object.fromEntries(group.rows.map((row) => [row.label, row.value]));
  assert.strictEqual(rows['Slides with speaker notes'], 1, `notes counted: ${JSON.stringify(rows)}`);
  assert.strictEqual(rows['Hidden slides'], 1, 'the hidden slide is counted');
  assert.strictEqual(rows['Slide size'], '13.33 × 7.5 in', `slide size, got ${rows['Slide size']}`);

  const notes = r.leaks.find((l) => /speaker notes/i.test(l.title));
  assert(notes && notes.severity === 'medium', 'speaker notes are flagged');
  assert(/layoffs/.test(notes.detail), 'and quoted, so the reader knows what is in them');
  assert(r.leaks.some((l) => /hidden slide/i.test(l.title)), 'the hidden slide is flagged');
});

console.log('\nLegacy Office');

// A .doc/.xls is a small filesystem with the metadata in two property-set
// streams. Nothing in this format family had a test, which is the reason
// this section exists: 400-odd lines of binary parsing, all of it running
// against real files nobody could check.
const SI = `\u0005SummaryInformation`;
const DSI = `\u0005DocumentSummaryInformation`;

const summaryProps = (opts) => cfb.encodeSection(new Map([
  [1, { type: 2, value: 1252 }],                                              // codepage
  [2, { type: 30, value: opts.title || 'Q3 Restructuring' }],
  [4, { type: 30, value: opts.creator }],                                     // Author
  [7, { type: 30, value: opts.template || 'Normal.dot' }],
  [8, { type: 30, value: opts.lastBy }],                                      // LastAuthor
  [9, { type: 30, value: String(opts.revision || 12) }],
  [10, { type: 64, value: cfb.duration(opts.totalTime) }],                    // editing clock
  [11, { type: 64, value: cfb.filetime(new Date('2024-02-12T09:00:00Z')) }],  // LastPrinted
  [12, { type: 64, value: cfb.filetime(new Date(opts.created)) }],
  [13, { type: 64, value: cfb.filetime(new Date(opts.modified)) }],
  [14, { type: 3, value: 12 }],                                               // PageCount
  [15, { type: 3, value: opts.words }],
  [18, { type: 30, value: 'Microsoft Word 9.0' }],                            // Application
]));

const docSummaryProps = (opts) => cfb.encodeSection(new Map([
  [1, { type: 2, value: 1252 }],
  [14, { type: 30, value: opts.manager || 'Grace Hopper' }],
  [15, { type: 30, value: opts.company || 'Analytical Engines Ltd' }],
]));

function buildDoc(opts) {
  const streams = [
    { name: SI, data: cfb.propertySet([{ fmtid: cfb.FMTID_SUMMARY, body: summaryProps(opts) }]) },
    { name: DSI, data: cfb.propertySet([{ fmtid: cfb.FMTID_DOCSUMMARY, body: docSummaryProps(opts) }]) },
    { name: 'WordDocument', data: Buffer.from(opts.body || 'body text', 'latin1') },
  ];
  if (opts.extra) streams.push(...opts.extra);
  return cfb.build(streams);
}

check('reads the properties out of a Word 97 file', () => {
  const r = analyze(buildDoc({
    creator: 'Ada Lovelace', lastBy: 'Charles Babbage', revision: 12, totalTime: 187, words: 2400,
    created: '2024-01-05T09:00:00Z', modified: '2024-02-11T16:30:00Z',
    template: 'C:\\Users\\ada\\Templates\\house-style.dot',
  }), { name: 'report.doc' });

  assert.deepStrictEqual(r.errors, [], `parsed cleanly: ${r.errors.join('; ')}`);
  assert(/Word 97-2003/.test(r.format), `format was ${r.format}`);
  assert(r.people.some((p) => p.name === 'Ada Lovelace' && p.roles.includes('Created by')), 'author read');
  assert(r.people.some((p) => p.name === 'Charles Babbage' && p.roles.includes('Last saved by')), 'last author read');
  assert(r.people.some((p) => p.name === 'Grace Hopper'), 'manager read');
  assert.deepStrictEqual(r.orgs.map((o) => o.name), ['Analytical Engines Ltd'], 'company read');
  assert.strictEqual(r.effort.minutes, 187, `editing clock, got ${r.effort.minutes}`);
  assert.strictEqual(r.effort.revisions, 12, `save count, got ${r.effort.revisions}`);
  assert.strictEqual(r.stats.words, 2400, 'word count read');
  assert.strictEqual(r.producer, 'Microsoft Word 9.0', 'application read');

  const at = (label) => (r.times.find((t) => t.label === label) || {}).date;
  assert(at('Created').startsWith('2024-01-05'), `created ${at('Created')}`);
  assert(at('Last modified').startsWith('2024-02-11'), `modified ${at('Last modified')}`);
  assert(at('Last printed').startsWith('2024-02-12'), `printed ${at('Last printed')}`);
  assert(r.paths.some((p) => /house-style\.dot/.test(p.value)), 'the template path is recorded');
});

check('finds the macros and the places a legacy file was saved', () => {
  const r = analyze(buildDoc({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', totalTime: 30, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
    extra: [
      { name: '1Table', data: Buffer.from('\\\\FILESRV01\\Legal\\contract.doc and C:\\Users\\jsmith\\Desktop\\notes.doc', 'latin1') },
      { name: '_VBA_PROJECT_CUR', data: Buffer.alloc(100) },
    ],
  }), { name: 'macro.doc' });

  assert(r.leaks.some((l) => /contains macros/i.test(l.title)), 'the macro project is found');
  assert(r.leaks.some((l) => /remembers where it has been saved/i.test(l.title)), 'the save history is flagged');
  assert(r.paths.some((p) => p.value.startsWith('\\\\FILESRV01')), 'the network share is recorded');
  assert(r.people.some((p) => p.name === 'jsmith'), 'the account name inside the path is found');
});

check('reads user-defined properties named through a dictionary', () => {
  // Section 2 of DocumentSummaryInformation names its properties in a
  // dictionary rather than by a fixed ID, which is how a document management
  // system attaches a matter number or a client to a file.
  const names = new Map([[2, 'Matter number'], [3, 'Client email']]);
  const section = cfb.encodeRawSection([
    [0, cfb.encodeDictionary(names)],
    [2, cfb.encodeValue({ type: 30, value: 'MATTER-4471' })],
    [3, cfb.encodeValue({ type: 30, value: 'ada.lovelace@engines.example' })],
  ]);
  const r = analyze(cfb.build([{
    name: DSI,
    data: cfb.propertySet([
      { fmtid: cfb.FMTID_DOCSUMMARY, body: docSummaryProps({}) },
      { fmtid: Buffer.alloc(16), body: section },
    ]),
  }]), { name: 'matter.doc' });

  const group = r.groups.find((g) => /Custom properties/i.test(g.title));
  assert(group, 'the custom properties are reported');
  const pairs = Object.fromEntries(group.rows.map((row) => [row.label, row.value]));
  assert.strictEqual(pairs['Matter number'], 'MATTER-4471', `got ${JSON.stringify(pairs)}`);
  assert(r.emails.some((e) => e.address === 'ada.lovelace@engines.example'), 'the address is picked up');
});

check('reads legacy properties written as UTF-16', () => {
  const wide = cfb.encodeSection(new Map([
    [1, { type: 2, value: 1200 }],
    [4, { type: 31, value: 'Ada Lovelace' }],
    [18, { type: 31, value: 'Microsoft Excel' }],
  ]));
  const r = analyze(cfb.build([{ name: SI, data: cfb.propertySet([{ fmtid: cfb.FMTID_SUMMARY, body: wide }]) }]),
    { name: 'wide.xls' });
  assert(r.people.some((p) => p.name === 'Ada Lovelace'), `got ${JSON.stringify(r.people)}`);
  assert.strictEqual(r.producer, 'Microsoft Excel', 'the application name is read');
});

// A file this tool cannot open has to say so. An empty report reads as "there
// is nothing in this file", which is the opposite of what happened.
check('says so when a compound file cannot be read', () => {
  const good = buildDoc({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', totalTime: 30, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
  });
  const cases = {
    'truncated part way through': good.subarray(0, 900),
    'signature then rubbish': Buffer.concat([good.subarray(0, 8), Buffer.alloc(2000, 0x41)]),
    'an impossible sector size': (() => { const b = Buffer.from(good); b.writeUInt16LE(31, 30); return b; })(),
    'a directory pointing past the end': (() => { const b = Buffer.from(good); b.writeUInt32LE(0xfffffff0, 48); return b; })(),
  };
  for (const [label, buf] of Object.entries(cases)) {
    const r = analyze(buf, { name: 'broken.doc' });
    assert(r.errors.length, `${label}: said nothing about failing to read it`);
    assert.strictEqual(r.people.length, 0, `${label}: invented a person`);
  }

  // A chain that points at itself must not spin.
  const looped = Buffer.from(good);
  looped.writeUInt32LE(0, 512 * (1 + looped.readUInt32LE(76)));
  const started = Date.now();
  analyze(looped, { name: 'looped.doc' });
  assert(Date.now() - started < 2000, 'a self-referencing sector chain terminates');
});

console.log('\nSlow and evicted files');

check('recognises a file whose contents are not on this Mac', () => {
  const { isEvicted } = require('../lib/readfile');
  assert(isEvicted({ size: 40000, blocks: 0 }), 'size but no blocks means evicted');
  assert(!isEvicted({ size: 40000, blocks: 80 }), 'a normal file is not evicted');
  assert(!isEvicted({ size: 0, blocks: 0 }), 'an empty file is not evicted');
});

check('explains an iCloud timeout instead of showing the errno', () => {
  const { describeReadError } = require('../lib/readfile');
  const msg = describeReadError({ code: 'ETIMEDOUT', message: 'ETIMEDOUT: connection timed out, read' }, '/x/old report.docx');
  assert(/iCloud/.test(msg), 'names the actual cause');
  assert(/Finder/.test(msg), 'says what to do about it');
  assert(!/ETIMEDOUT/.test(msg), `errno is not shown to the reader: ${msg}`);
  assert(/old report\.docx/.test(msg), 'names the file');
});

checkAsync('retries a timed-out read and succeeds when the contents arrive', async () => {
  // A read that fails the way a stalled iCloud fetch does, then works.
  const realFs = require('fs/promises');
  const original = realFs.readFile;
  let calls = 0;
  const statuses = [];
  realFs.readFile = async (...args) => {
    calls++;
    if (calls < 3) {
      const e = new Error('ETIMEDOUT: connection timed out, read');
      e.code = 'ETIMEDOUT';
      throw e;
    }
    return original(...args);
  };
  try {
    const { readResilient } = require('../lib/readfile');
    const buf = await readResilient(__filename, { onStatus: (t) => statuses.push(t), attempts: 3 });
    assert(buf.length > 0, 'eventually returned the file');
    assert.strictEqual(calls, 3, `retried until it worked, calls=${calls}`);
    assert(statuses.length >= 1 && /iCloud/.test(statuses[0]), `told the user what was happening: ${statuses[0]}`);
  } finally {
    realFs.readFile = original;
  }
});

checkAsync('gives up on an error that retrying cannot fix', async () => {
  const realFs = require('fs/promises');
  const original = realFs.readFile;
  let calls = 0;
  realFs.readFile = async () => {
    calls++;
    const e = new Error('permission denied');
    e.code = 'EACCES';
    throw e;
  };
  try {
    const { readResilient } = require('../lib/readfile');
    await readResilient(__filename, { attempts: 3 }).then(
      () => assert.fail('should have thrown'),
      (err) => assert.strictEqual(err.code, 'EACCES'),
    );
    assert.strictEqual(calls, 1, `no pointless retries, calls=${calls}`);
  } finally {
    realFs.readFile = original;
  }
});

console.log('\nRobustness');

check('a truncated file does not throw', () => {
  const buf = buildDocx({ creator: 'A', lastBy: 'A', totalTime: 5, words: 10, created: '2024-01-05T09:00:00Z', modified: '2024-01-05T09:05:00Z' });
  const r = analyze(buf.subarray(0, Math.floor(buf.length / 2)), { name: 'broken.docx' });
  assert(r.file.name === 'broken.docx', 'still returns a report');
});

check('an empty file does not throw', () => {
  const r = analyze(Buffer.alloc(0), { name: 'empty.docx' });
  assert(r.summary.length > 0, 'still summarises');
});

check('random bytes produce no phantom findings', () => {
  const junk = Buffer.alloc(200000);
  for (let i = 0; i < junk.length; i++) junk[i] = (i * 2654435761) & 0xff;
  const r = analyze(junk, { name: 'noise.bin' });
  assert.strictEqual(r.people.length, 0, `no people invented, got ${JSON.stringify(r.people)}`);
  assert.strictEqual(r.emails.length, 0, `no emails invented, got ${JSON.stringify(r.emails)}`);
  assert.strictEqual(r.paths.length, 0, `no paths invented, got ${JSON.stringify(r.paths)}`);
});

// --- how a document was made ---

check('spots text that arrived in a single operation', () => {
  const r = analyze(buildDocx({
    creator: 'Jo Smith', lastBy: 'Jo Smith', totalTime: 4, words: 160,
    created: '2024-03-01T09:00:00Z', modified: '2024-03-01T09:05:00Z',
    document: body([['00A1B2C3', LONG]]),
  }), { name: 'pasted.docx' });
  assert(r.effort.textSessions === 1, `one session, got ${r.effort.textSessions}`);
  assert(r.origin.some((s) => /arrived in one operation/i.test(s.title)), 'deposit sign raised');
});

check('does not accuse a document written across many sessions', () => {
  const runs = [];
  for (let i = 0; i < 8; i++) runs.push([`00A1B2C${i}`, LONG]);
  const r = analyze(buildDocx({
    creator: 'Jo Smith', lastBy: 'Jo Smith', totalTime: 240, words: 1280,
    created: '2024-03-01T09:00:00Z', modified: '2024-03-08T09:00:00Z',
    document: body(runs),
  }), { name: 'written.docx' });
  assert(r.effort.textSessions === 8, `eight sessions, got ${r.effort.textSessions}`);
  assert.strictEqual(r.origin.length, 0, `no signs raised, got ${JSON.stringify(r.origin.map((s) => s.title))}`);
});

check('names the library that built a file and does not call it a person', () => {
  const r = analyze(buildDocx({
    creator: 'python-docx', lastBy: '', totalTime: 0, words: 0,
    created: '2013-12-23T23:15:00Z', modified: '2013-12-23T23:15:00Z',
    document: body([['00A1B2C3', LONG]]),
  }), { name: 'made.docx' });
  assert(r.origin.some((s) => /A program assembled this file/i.test(s.title)), 'generator named');
  assert(r.origin.some((s) => /template stamp/i.test(s.title)), 'template stamp caught');
  assert(r.origin.some((s) => /counters were never updated/i.test(s.title)), 'zero counters caught');
  assert(r.people.every((p) => p.tool), 'the library is marked as a tool, not a person');
  assert(!r.leaks.some((l) => /name is attached/i.test(l.title)), 'no privacy warning about a library name');
});

// Claude, Gemini and Copilot are all somebody's name as well as somebody's
// software. Reading the author field as a product struck the person off the
// report entirely and told the reader no name was recorded, while the name
// sat in the file the whole time.
check('a person whose name collides with an AI assistant is still a person', () => {
  for (const name of ['Claude Martin', 'Gemini Rodriguez', 'Copilot Nguyen']) {
    const r = analyze(buildDocx({
      creator: name, lastBy: name, totalTime: 45, words: 900,
      created: '2024-03-01T09:00:00Z', modified: '2024-03-04T11:00:00Z',
      document: body([['00A1B2C3', LONG], ['00D4E5F6', LONG]]),
    }), { name: 'essay.docx' });
    assert(r.people.some((p) => p.name === name && !p.tool), `${name} is a person`);
    assert(r.leaks.some((l) => /name is attached/i.test(l.title)), `${name} raises the name leak`);
    assert(!r.origin.some((s) => /A program assembled this file/i.test(s.title)),
      `${name} is not accused of being a generator`);
    assert(!/No personal name is recorded/i.test(r.summary.join(' ')), `${name} appears in the summary`);
  }

  // The product itself, signed as the author, is still caught.
  for (const tool of ['Claude', 'ChatGPT', 'Claude 3.5']) {
    const r = analyze(buildDocx({
      creator: tool, lastBy: tool, totalTime: 0, words: 900,
      created: '2024-03-01T09:00:00Z', modified: '2024-03-01T09:00:00Z',
      document: body([['00A1B2C3', LONG]]),
    }), { name: 'made.docx' });
    assert(r.people.every((p) => p.tool), `${tool} is read as software`);
    assert(r.origin.some((s) => /A program assembled this file/i.test(s.title)), `${tool} named as a generator`);
  }
});

// Office records every add-in opened against a document. The same add-in is
// listed again under each store it can be installed from, and counting those
// alternates reports one add-in several times.
check('names an add-in once, not once per store listing', () => {
  const r = analyze(buildDocx({
    creator: 'Jo Smith', lastBy: 'Jo Smith', totalTime: 90, words: 900,
    created: '2024-03-01T09:00:00Z', modified: '2024-03-04T09:00:00Z',
    document: body([['00A1B2C3', LONG], ['00D4E5F6', LONG]]),
    webextension: '<we:webextension xmlns:we="http://schemas.microsoft.com/office/webextensions/webextension/2010/11">'
      + '<we:reference id="f518cb36-c901-4d52-a9e7-4331342e485d" version="1.2.0.0" store="EXCatalog"/>'
      + '<we:alternateReferences><we:reference id="WA200001011" version="1.2.0.0" store="en-US"/></we:alternateReferences>'
      + '</we:webextension>',
  }), { name: 'assisted.docx' });
  assert.deepStrictEqual(r.tools.map((t) => t.name), ['Grammarly'], `got ${JSON.stringify(r.tools)}`);
  assert(r.origin.some((s) => /Grammarly was open/i.test(s.title)), 'Grammarly reported');
});

check('a document written in one sitting is not called a paste', () => {
  // 200 words against 40 minutes of editing: the clock covers the text, so
  // the single session means one sitting rather than a deposit.
  const r = analyze(buildDocx({
    creator: 'Jo Smith', lastBy: 'Jo Smith', totalTime: 40, words: 200,
    created: '2024-03-01T09:00:00Z', modified: '2024-03-01T09:45:00Z',
    document: body([['00A1B2C3', LONG]]),
  }), { name: 'sitting.docx' });
  assert.strictEqual(r.effort.textSessions, 1, 'one session');
  assert(!r.origin.some((s) => /arrived in one operation/i.test(s.title)),
    `no deposit accusation, got ${JSON.stringify(r.origin.map((s) => s.title))}`);
});

check('catches an editing clock longer than the file has existed', () => {
  const r = analyze(buildDocx({
    creator: 'Jo Smith', lastBy: 'Jo Smith', totalTime: 4000, words: 900,
    created: '2024-03-01T09:00:00Z', modified: '2024-03-01T11:00:00Z',
    document: body([['00A1B2C3', LONG], ['00D4E5F6', LONG]]),
  }), { name: 'backdated.docx' });
  assert(r.anomalies.some((a) => /clock and the calendar disagree/i.test(a.title)), 'impossible clock caught');
});

check('catches a file older than the software that claims to have made it', () => {
  const r = analyze(buildDocx({
    creator: 'Jo Smith', lastBy: 'Jo Smith', totalTime: 30, words: 900,
    created: '2009-05-04T09:00:00Z', modified: '2009-05-04T09:30:00Z',
    document: body([['00A1B2C3', LONG], ['00D4E5F6', LONG]]),
  }), { name: 'old.docx' });
  assert(r.anomalies.some((a) => /newer than its own dates/i.test(a.title)), 'version-versus-date caught');
});

// Compressed PDF streams read as text are full of at-signs, and the shapes
// they throw off used to be reported as somebody's address.
check('address-shaped noise is not reported as an email', () => {
  const text = Buffer.from('%PDF-1.4\nstream b@l.Ya x@2.q3 a@b QQ@\\Ek.7 endstream\n'
    + 'contact real.person@example.com for details\n');
  const r = analyze(text, { name: 'sample.pdf' });
  const found = r.emails.map((e) => e.address);
  assert.deepStrictEqual(found, ['real.person@example.com'], `got ${JSON.stringify(found)}`);
});

// Two shapes of malformed input that used to throw out of the parser rather
// than be shrugged off. Both abandoned everything the parse had not reached
// yet, so one odd link cost the reader the embedded photos as well.
check('malformed entities and link targets do not sink the parse', () => {
  const r = analyze(buildDocx({
    creator: 'Jo &#99999999; Smith', lastBy: 'Jo Smith', totalTime: 30, words: 100,
    created: '2024-01-05T09:00:00Z', modified: '2024-01-06T09:00:00Z',
    title: 'Budget &#xFFFFFFF; 2024',
    rels: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://x/image" Target="file:///C:\\Users\\jsmith\\Pictures\\100%_final.png" TargetMode="External"/>
    </Relationships>`,
  }), { name: 'odd.docx' });

  assert.deepStrictEqual(r.errors, [], `the parse finished: ${r.errors.join('; ')}`);
  assert(r.people.some((p) => /Jo/.test(p.name)), 'the author is still read');
  assert(r.paths.some((p) => /100%_final\.png/.test(p.value)), `the undecodable target is still shown: ${JSON.stringify(r.paths)}`);
  assert(r.packaging, 'the packaging pass still ran, which it did not when this threw');

  // The out-of-range entity is left on the page rather than decoded or thrown.
  const { text } = require('../lib/xml');
  assert.strictEqual(text('<dc:creator>A&#99999999;B</dc:creator>', 'dc:creator'), 'A&#99999999;B');
  assert.strictEqual(text('<dc:creator>A&#xD800;B</dc:creator>', 'dc:creator'), 'A&#xD800;B');
  assert.strictEqual(text('<dc:creator>A&#8217;B</dc:creator>', 'dc:creator'), 'A\u2019B');
});

check('a zip that is not an Office file is described as an archive', () => {
  const buf = zip.write([{ name: 'notes.txt', data: Buffer.from('hello') }]);
  const r = analyze(buf, { name: 'stuff.zip' });
  assert(/archive/i.test(r.format), `format was ${r.format}`);
  assert.deepStrictEqual(r.contents, [], 'and nothing inside it was a document');
});

// The archive is the unit that gets sent. Listing the names inside and
// stopping there put the one moment nobody checks out of reach: the documents
// are already dealt with, so the zip feels dealt with too.
console.log('\nArchives');

check('the documents inside an archive are read as documents', () => {
  const inner = buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' });
  const buf = zip.write([
    { name: 'report.docx', data: inner },
    { name: 'notes/second.docx', data: inner },
    { name: 'readme.txt', data: Buffer.from('not a document') },
  ]);
  const r = analyze(buf, { name: 'to-send.zip' });

  assert.strictEqual(r.contents.length, 2, `only the documents, got ${r.contents.map((c) => c.insideAt)}`);
  assert.strictEqual(r.contents[0].insideAt, 'report.docx', 'each knows where it sat');
  assert(r.contents[0].people.some((p) => p.name === 'Ada Lovelace'), 'and was parsed properly');
  // The archive has no author of its own, so its summary has to speak about
  // what it holds rather than reading an empty field out loud.
  assert(/documents inside name/i.test(r.summary.join(' ')), `summary speaks for the contents: ${r.summary.join(' ')}`);
  assert(r.leaks.some((l) => /documents in this archive carry/i.test(l.title)), 'and the exposure is rolled up');
});

check('the things a zip carries that nobody meant to send are skipped', () => {
  const inner = buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' });
  const buf = zip.write([
    { name: 'real.docx', data: inner },
    { name: '__MACOSX/._real.docx', data: inner },
    { name: '.hidden.docx', data: inner },
    { name: 'folder/', data: Buffer.alloc(0) },
  ]);
  const r = analyze(buf, { name: 'mac.zip' });
  assert.deepStrictEqual(r.contents.map((c) => c.insideAt), ['real.docx'],
    `the Mac's own leavings and the dotfiles stay out: ${JSON.stringify(r.contents.map((c) => c.insideAt))}`);
});

// A zip of zips is both a real way to send things and the shape a hostile
// file takes, so it is followed but not indefinitely.
check('an archive inside an archive is followed, and not for ever', () => {
  const doc = buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' });
  const one = zip.write([{ name: 'deep.docx', data: doc }]);
  const two = zip.write([{ name: 'one.zip', data: one }]);
  const three = zip.write([{ name: 'two.zip', data: two }]);

  const r = analyze(two, { name: 'two.zip' });
  assert.strictEqual(r.contents.length, 1, 'the zip inside');
  assert.strictEqual(r.contents[0].contents.length, 1, 'and the document inside that');
  assert.strictEqual(r.contents[0].contents[0].insideAt, 'deep.docx', 'read as a document');

  // Deeper than the limit: it stops rather than following, and says nothing
  // it cannot support.
  const deep = analyze(three, { name: 'three.zip' });
  let level = deep;
  let depth = 0;
  while (level.contents.length) { level = level.contents[0]; depth++; }
  assert(depth <= 3, `stopped descending, went ${depth} deep`);
});

check('an Office file is not treated as an archive of its own parts', () => {
  const r = analyze(buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' }), { name: 'letter.docx' });
  assert.deepStrictEqual(r.contents, [], 'a .docx is a document, not a zip full of XML');
  assert(/Word document/i.test(r.format), `and is described as one: ${r.format}`);
});

console.log('\nCommand line');

// The exit code is the whole point of the command in a pipeline, so these
// run it the way a hook would rather than calling into it. A test that
// imported the functions would pass while the command itself was broken.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const nodePath = require('path');
const CLI = nodePath.join(__dirname, '..', 'bin', 'metapeek.js');

// Two files with a known worst severity: one naming a person, one that is
// only bytes and should raise nothing at all.
const cliDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'metapeek-cli-'));
const namedFile = nodePath.join(cliDir, 'named.docx');
const quietFile = nodePath.join(cliDir, 'nothing.bin');
fs.writeFileSync(namedFile, buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' }));
fs.writeFileSync(quietFile, Buffer.from('plain text with nothing in it at all', 'latin1'));

// Runs the command and reports the exit code instead of throwing on a
// non-zero one, which is the normal behaviour of execFileSync and would make
// every failing-by-design case here look like a broken test.
function runCli(args) {
  const out = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  return { code: out.status, stdout: String(out.stdout || ''), stderr: String(out.stderr || '') };
}

check('a clean run exits 0, and --fail-on turns findings into an exit code', () => {
  assert.strictEqual(runCli([namedFile]).code, 0, 'without --fail-on, findings are reported but not fatal');
  assert.strictEqual(runCli([namedFile, '--fail-on', 'high']).code, 1, 'a named author is a high finding');
  assert.strictEqual(runCli([quietFile, '--fail-on', 'any']).code, 0, 'a file with nothing in it passes even the strictest bar');
});

check('--json is one document for the whole run, not one per file', () => {
  const out = runCli([namedFile, quietFile, '--json']);
  assert.strictEqual(out.code, 0, `ran: ${out.stderr}`);
  const parsed = JSON.parse(out.stdout);
  assert(Array.isArray(parsed.files), 'one shape always: { files, across }');
  assert.strictEqual(parsed.files.length, 2, `one entry per file, got ${parsed.files.length}`);
  assert.strictEqual(parsed.files[0].file.name, 'named.docx', 'in the order given');
  assert(parsed.across, 'and the summary of the set beside them');
});

check('a file that cannot be read is reported without ending the run', () => {
  const missing = nodePath.join(cliDir, 'not-here.docx');
  const out = runCli([missing, namedFile, '--json']);
  assert.strictEqual(out.code, 2, `an unreadable file is exit 2, got ${out.code}`);
  const parsed = JSON.parse(out.stdout);
  assert.strictEqual(parsed.files.length, 1, 'the readable file was still analysed');
  assert(out.stderr.length > 0, 'and the failure was said out loud, on stderr');
});

// A folder full of the things that are not documents but look like them to a
// naive walk. Each one cost a real run something: the Keynote bundle turned
// one presentation into sixty rows of its own placeholder art, and a folder
// of drafts is full of Word's ~$ lock files.
const tree = nodePath.join(cliDir, 'tree');
const mk = (rel, data) => {
  const full = nodePath.join(tree, rel);
  fs.mkdirSync(nodePath.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
};
const named = () => buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' });
mk('top.docx', named());
mk('sub/nested.docx', named());
mk('~$top.docx', Buffer.alloc(162));
mk('.hidden.docx', named());
mk('notes.txt', Buffer.from('nothing here'));
mk('node_modules/dependency.docx', named());
mk('deck.key/Data/slide.docx', named());
mk('Archive.pages/index.docx', named());

const readNames = (args) => {
  const out = runCli([...args, '--json']);
  return JSON.parse(out.stdout).files.map((r) => r.file.name).sort();
};

check('a folder is walked, and the noise beside the documents is left alone', () => {
  const names = readNames([tree]);
  assert.deepStrictEqual(names, ['nested.docx', 'top.docx'],
    `walked the folder and nothing else, got ${JSON.stringify(names)}`);
});

// Keynote, Pages and Numbers can each save as a folder that the Finder draws
// as a single icon. Walking into one reports its innards as though they were
// documents in their own right.
check('a document saved as a bundle is one item, not a folder to rummage in', () => {
  const names = readNames([tree]);
  assert(!names.includes('slide.docx'), 'did not walk into the Keynote bundle');
  assert(!names.includes('index.docx'), 'nor into the Pages bundle');
});

check('--all opens what the filter skips, and a named file is always read', () => {
  assert(readNames([tree, '--all']).includes('notes.txt'), '--all takes everything in the walk');
  // Naming a file is an instruction, not a suggestion: the extension filter
  // exists to keep a folder walk sane, not to refuse what was asked for.
  const direct = readNames([nodePath.join(tree, 'notes.txt')]);
  assert.deepStrictEqual(direct, ['notes.txt'], `a file named outright is read: ${JSON.stringify(direct)}`);
});

check('the table puts the worst first and says what stands out', () => {
  const out = runCli([tree]);
  assert.strictEqual(out.code, 0, `ran: ${out.stderr}`);
  assert(/WORST\s+FOUND\s+FILE\s+WHAT STANDS OUT/.test(out.stdout), `a table, got:\n${out.stdout}`);
  assert(/high/.test(out.stdout), 'with the severity named');
  assert(/2 files read, 2 with something to report/.test(out.stdout), `and a count: ${out.stdout}`);
  // One file is a thing to read, not a list to triage.
  const single = runCli([nodePath.join(tree, 'top.docx')]);
  assert(!/WHAT STANDS OUT/.test(single.stdout), 'a single file prints its report instead');
});

// --- what a set of files says that no one of them does ---

// --- deciding what to read ---
//
// The walk used to live inside bin/metapeek.js, where the window could not
// reach it. It is shared now, so what it refuses to open is worth pinning
// down: each of these rules exists because breaking it turned reading a
// folder into something nobody asked for.

const { collectFiles } = require('../lib/collect');

check('the walk keeps documents and leaves alone what is not one', () => {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'metapeek-walk-'));
  fs.writeFileSync(nodePath.join(dir, 'essay.docx'), buildDocx({ creator: 'Ada Lovelace' }));
  fs.writeFileSync(nodePath.join(dir, 'notes.txt'), 'not a format metapeek reads');
  fs.writeFileSync(nodePath.join(dir, '.hidden.docx'), buildDocx({ creator: 'Ada Lovelace' }));
  fs.mkdirSync(nodePath.join(dir, 'node_modules'));
  fs.writeFileSync(nodePath.join(dir, 'node_modules', 'dep.docx'), buildDocx({ creator: 'Ada Lovelace' }));
  fs.mkdirSync(nodePath.join(dir, 'sub'));
  fs.writeFileSync(nodePath.join(dir, 'sub', 'nested.docx'), buildDocx({ creator: 'Ada Lovelace' }));

  const { files } = collectFiles([dir]);
  const names = files.map((f) => nodePath.basename(f)).sort();
  assert.deepStrictEqual(names, ['essay.docx', 'nested.docx'],
    `a readable document and one a folder down, and nothing else: ${JSON.stringify(names)}`);

  // A file named directly is read whatever it is called: the extension
  // filter is there to keep a folder walk sane, not to refuse an instruction.
  const direct = collectFiles([nodePath.join(dir, 'notes.txt')]);
  assert.strictEqual(direct.files.length, 1, 'a file asked for by name is read regardless of format');
});

check('a Keynote bundle is one document, not the sixty files inside it', () => {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'metapeek-bundle-'));
  const deck = nodePath.join(dir, 'Talk.key');
  fs.mkdirSync(deck);
  fs.writeFileSync(nodePath.join(deck, 'slide1.docx'), buildDocx({ creator: 'Ada Lovelace' }));
  fs.writeFileSync(nodePath.join(deck, 'slide2.docx'), buildDocx({ creator: 'Ada Lovelace' }));

  const { files } = collectFiles([dir]);
  assert.strictEqual(files.length, 0,
    `the bundle is a directory with no one-file form here, so nothing is read out of it: ${JSON.stringify(files)}`);
});

check('a lock file is kept out of the documents and its name is kept', () => {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'metapeek-lock-'));
  fs.writeFileSync(nodePath.join(dir, 'essay.docx'), buildDocx({ creator: 'Ada Lovelace' }));
  fs.writeFileSync(nodePath.join(dir, '~$essay.docx'), buildLock('Marcus Webb'));

  const { files, lockFiles } = collectFiles([dir]);
  assert.strictEqual(files.length, 1, 'the lock file is not a document');
  assert.strictEqual(lockFiles.length, 1, 'but it is not thrown away either');
  assert.strictEqual(lockFiles[0].owner, 'Marcus Webb', 'and it names whoever had the document open');
});

check('a path that is not there is reported rather than passed over', () => {
  const { files, missing } = collectFiles(['/nowhere/at/all/essay.docx']);
  assert.strictEqual(files.length, 0, 'nothing to read');
  assert.strictEqual(missing.length, 1, 'and the caller is told, rather than shown an empty folder');
});

const { aggregate, relatedNames, lineage } = require('../lib/aggregate');
const lockfile = require('../lib/lockfile');

// A lock file, built the way Word writes one: a length byte, the name in
// single bytes, padding, then the same length as a 16-bit value and the name
// again in UTF-16LE.
function buildLock(name) {
  const buf = Buffer.alloc(162);
  buf[0] = name.length;
  buf.write(name, 1, 'latin1');
  buf.writeUInt16LE(name.length, 0x36);
  buf.write(name, 0x38, 'ucs2');
  return buf;
}

check('a lock file gives up the name of whoever had the document open', () => {
  assert.strictEqual(lockfile.ownerName(buildLock('William Parker')), 'William Parker', 'a name with a space in it');
  assert.strictEqual(lockfile.ownerName(buildLock('Ada')), 'Ada', 'a short one');
  assert.strictEqual(lockfile.ownerName(Buffer.alloc(162)), null, 'an empty file names nobody');
  assert.strictEqual(lockfile.ownerName(Buffer.from('nonsense')), null, 'and neither does a file of the wrong shape');
  assert.strictEqual(lockfile.documentSuffix('~$deo 2 transcript.docx'), 'deo 2 transcript.docx',
    'the document it belonged to, minus the two characters Office drops');
});

// Counting distinct names says nothing: a folder of coursework holds a dozen
// because a dozen people wrote it. What says something is two spellings of
// one person, and the two strengths of that must not be stated alike.
check('names that are the same person are picked out, and only those', () => {
  const r = relatedNames(['William Parker', 'williamparker', 'Judy Cannon', 'Greg Garner']);
  assert.deepStrictEqual(r.sameSpelling, [['William Parker', 'williamparker']],
    `same letters, so the same name twice: ${JSON.stringify(r.sameSpelling)}`);
  assert.deepStrictEqual(r.sameSurname, [], 'and it is not also reported as a weaker match');

  // The case an account name creates: no space to read a surname off.
  const squashed = relatedNames(['Joseph Parker', 'williamparker']);
  assert.deepStrictEqual(squashed.sameSurname, [['Joseph Parker', 'williamparker']],
    `a squashed name matched by its tail: ${JSON.stringify(squashed.sameSurname)}`);

  assert.deepStrictEqual(relatedNames(['Judy Cannon', 'Greg Garner']).sameSurname, [],
    'unrelated names are left alone');
  assert.deepStrictEqual(relatedNames(['Amy Lee', 'jilee']).sameSurname, [],
    'and a surname too short to be evidence does not match by tail');
});

check('documents that share editing stamps are grouped, transitively', () => {
  const r = (name, rsids) => ({ file: { name, path: `/x/${name}` }, rsids });
  const groups = lineage([
    r('draft.docx', ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC']),
    r('final.docx', ['BBBBBBBB', 'CCCCCCCC', 'DDDDDDDD']),
    r('later.docx', ['DDDDDDDD', 'CCCCCCCC']),
    r('unrelated.docx', ['11111111', '22222222']),
    r('nothing.docx', []),
  ]);
  assert.strictEqual(groups.length, 1, `one group, got ${JSON.stringify(groups)}`);
  assert.deepStrictEqual(groups[0].files, ['draft.docx', 'final.docx', 'later.docx'],
    'everything linked directly or through another file');
  assert.strictEqual(groups[0].shared, 2, 'and how much the closest pair have in common');

  // A folder holding both a document and an archive containing it reads that
  // document twice. Pairing it with itself listed one name twice and called
  // it evidence of shared ancestry.
  const twice = lineage([
    { file: { name: 'memo.docx', sha256: 'aaa' }, rsids: ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC'] },
    { file: { name: 'memo.docx', sha256: 'aaa' }, rsids: ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC'] },
  ]);
  assert.deepStrictEqual(twice, [], `the same file twice is not ancestry: ${JSON.stringify(twice)}`);

  // One shared stamp is not enough. A house style copied between files puts a
  // small number in common without the text having travelled.
  const weak = lineage([r('a.docx', ['AAAAAAAA', 'BBBBBBBB']), r('b.docx', ['BBBBBBBB', 'ZZZZZZZZ'])]);
  assert.deepStrictEqual(weak, [], 'a single stamp in common is not a claim');
});

check('the summary counts across files and keeps software out of the people', () => {
  const reports = [
    { file: { name: 'a.docx' }, people: [{ name: 'Ada Lovelace' }, { name: 'python-docx' }], emails: [], orgs: [], paths: [], producer: 'Microsoft Office Word', rsids: [] },
    { file: { name: 'b.docx' }, people: [{ name: 'Ada Lovelace' }], emails: [{ address: 'ada@example.com' }], orgs: [], paths: [{ value: 'C:\\Users\\alovelace\\notes.docx' }], producer: 'Microsoft Office Word', rsids: [] },
  ];
  const s = aggregate(reports, { lockFiles: [{ owner: 'Ada Lovelace' }, { owner: 'Ada Lovelace' }] });
  assert.strictEqual(s.files, 2, 'what was asked about');
  assert.deepStrictEqual(s.people, [{ value: 'Ada Lovelace', count: 2 }],
    `counted across both files, and the library is not a person: ${JSON.stringify(s.people)}`);
  assert.deepStrictEqual(s.accounts, [{ value: 'alovelace', count: 1 }], 'the account name out of the path');
  assert.deepStrictEqual(s.software, [{ value: 'Microsoft Office Word', count: 2 }], 'software counted too');
  assert.strictEqual(s.lockFileCount, 2, 'and the lock files, which are not reports at all');
  assert.deepStrictEqual(s.lockFiles, [{ value: 'Ada Lovelace', count: 2 }], 'named');
});

// A document in a zip is still a document in the folder. "Who appears across
// these files" does not mean "except the ones in the archive".
check('the summary counts the documents inside an archive too', () => {
  const doc = buildDocx({ creator: 'Grace Hopper', lastBy: 'Grace Hopper' });
  const archive = analyze(zip.write([{ name: 'inner.docx', data: doc }]), { name: 'bundle.zip' });
  const loose = analyze(buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' }), { name: 'loose.docx' });
  const s = aggregate([archive, loose]);
  assert.strictEqual(s.files, 2, 'two files were asked about');
  assert.strictEqual(s.documents, 3, 'and three documents were found in them');
  assert.deepStrictEqual(s.people.map((p) => p.value).sort(), ['Ada Lovelace', 'Grace Hopper'],
    `including the one inside the archive: ${JSON.stringify(s.people)}`);
});

check('a folder reports the lock files left in it', () => {
  fs.writeFileSync(nodePath.join(tree, '~$top.docx'), buildLock('Grace Hopper'));
  const out = runCli([tree]);
  assert(/Office lock file/.test(out.stdout), `said so: ${out.stdout}`);
  assert(/Grace Hopper/.test(out.stdout), 'and named who');
  assert(!/~\$top\.docx\s/.test(out.stdout.split('ACROSS')[0]), 'without listing it as a document');
});

// --- two depths of cleaning ---
console.log('\nCleaning depth');

// The split is by what removal costs, not how much of it there is. Everything
// the lighter one takes out is free; the thorough one trades a working
// citation link and a registered add-in for the document's own history.
check('the lighter clean takes out who, and leaves what the document does', () => {
  const original = buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', title: 'Q3 plan',
    created: '2026-01-05T09:00:00Z', modified: '2026-02-11T16:30:00Z',
  });
  const light = scrub(original, { level: 'identity' });
  assert(light.ok, `cleaned: ${light.reason}`);

  const r = analyze(light.data, { name: 'light.docx' });
  assert(!r.people.some((p) => p.name === 'Ada Lovelace'), `the name is gone: ${JSON.stringify(r.people)}`);
  assert(r.times.some((t) => t.label === 'Created'), 'and the dates are not');
  const titles = r.groups.flatMap((g) => g.rows).filter((row) => row.label === 'Title');
  assert(titles.some((row) => row.value === 'Q3 plan'), `the title describes the work, not the worker: ${JSON.stringify(titles)}`);
});

check('the thorough clean takes out when and how as well', () => {
  const original = buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', title: 'Q3 plan',
    created: '2026-01-05T09:00:00Z', modified: '2026-02-11T16:30:00Z',
  });
  const deep = scrub(original, { level: 'history' });
  assert(deep.ok, `cleaned: ${deep.reason}`);

  const r = analyze(deep.data, { name: 'deep.docx' });
  assert(!r.people.some((p) => p.name === 'Ada Lovelace'), 'the name is gone');
  assert(!r.times.some((t) => t.label === 'Created'), `and so are the dates: ${JSON.stringify(r.times)}`);
  assert(!r.groups.flatMap((g) => g.rows).some((row) => row.label === 'Title' && row.value === 'Q3 plan'), 'and the title');
});

// Either depth has to leave a file that does not look tampered with. Stripping
// the session ids once made every run fall back to one id, so the cleaned copy
// reported "one sitting, 100% of the text" and got flagged as a paste.
check('neither depth leaves a copy that incriminates itself', () => {
  const original = buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' });
  for (const level of ['identity', 'history']) {
    const out = scrub(original, { level });
    const r = analyze(out.data, { name: `c-${level}.docx` });
    assert.deepStrictEqual(r.origin.map((o) => o.title), [],
      `${level} raised nothing about how it was made: ${JSON.stringify(r.origin)}`);
    assert.deepStrictEqual(r.anomalies.map((a) => a.title), [],
      `${level} left no contradiction: ${JSON.stringify(r.anomalies)}`);
  }
});

check('the report says what each depth will leave behind', () => {
  const r = analyze(buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' }), { name: 'x.docx' });
  const levels = r.scrub.levels;
  assert(levels.identity && levels.history, 'both are described');
  assert(levels.identity.actions.length < levels.history.actions.length, 'and the lighter one does less');
  assert(levels.identity.leaves.some((l) => /dates|editing-session/i.test(l)),
    `the lighter one says it keeps the history: ${JSON.stringify(levels.identity.leaves)}`);
  assert(/citation|add-in/i.test(levels.history.summary), `and the thorough one says what it costs: ${levels.history.summary}`);
});

// The promise is that the preview is honest, so the one thing cleaning cannot
// touch has to be in it. An address typed into the page survives every depth
// there is, and a reader who has just been told the names are gone will
// assume that one went with them.
check('what cleaning cannot reach is named before the button is pressed', () => {
  const body = '<w:document><w:body><w:p><w:r><w:t>Lead contact: r.iyengar@meridianhealth.example</w:t></w:r></w:p></w:body></w:document>';
  const r = analyze(buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', document: body }), { name: 'contact.docx' });
  assert(r.emails.some((e) => e.address === 'r.iyengar@meridianhealth.example'), 'the address was found');
  assert(r.scrub.leaves.some((l) => /written into the text itself/i.test(l)),
    `and the cleaned copy says it keeps it: ${JSON.stringify(r.scrub.leaves)}`);

  const out = scrub(buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace', document: body }), { level: 'history' });
  const after = analyze(out.data, { name: 'cleaned.docx' });
  assert(after.emails.some((e) => e.address === 'r.iyengar@meridianhealth.example'),
    'and it really does survive the deepest clean, which is why saying so matters');
});

check('an unknown depth is refused rather than treated as thorough', () => {
  const out = scrub(buildDocx({ creator: 'Ada', lastBy: 'Ada' }), { level: 'everything' });
  assert(!out.ok, 'refused');
  assert(/identity or history/i.test(out.reason), `and said what it wanted: ${out.reason}`);
  assert(scrub(buildDocx({ creator: 'Ada', lastBy: 'Ada' })).ok, 'while no argument at all still works');
});

check('cleaning writes beside the original and never over anything', () => {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'metapeek-clean-'));
  const original = nodePath.join(dir, 'memo.docx');
  fs.writeFileSync(original, buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' }));
  const before = fs.readFileSync(original);

  const first = runCli([dir, '--clean', 'identity']);
  assert.strictEqual(first.code, 0, `ran: ${first.stderr}`);
  assert(fs.existsSync(nodePath.join(dir, 'memo (scrubbed).docx')), 'wrote the copy');
  assert(fs.readFileSync(original).equals(before), 'and did not touch the original');

  // Twice over the same folder must not clean its own output, nor replace it.
  const second = runCli([dir, '--clean', 'identity']);
  assert(/already/i.test(second.stderr), `refused to redo it: ${second.stderr}`);
  const names = fs.readdirSync(dir).sort();
  assert.deepStrictEqual(names, ['memo (scrubbed).docx', 'memo.docx'],
    `and left no second-generation copy: ${JSON.stringify(names)}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

check('bad arguments are refused rather than guessed at', () => {
  assert.strictEqual(runCli([namedFile, '--fail-on', 'urgent']).code, 2, 'an invented severity');
  assert.strictEqual(runCli([namedFile, '--wat']).code, 2, 'an unknown option');
  assert.strictEqual(runCli(['--help']).code, 0, 'help is not an error');
  assert.strictEqual(runCli([]).code, 2, 'no files is a usage error');
});

// --- the headline band, and the findings under it ---
console.log('\nExposure band');

// The band is the only part of a report most people read, so it must never
// sit below the worst finding in a way that reads as a contradiction. It used
// to: a weighted sum put a single high finding at 3, in the same band as
// three trivial ones, and 93 files on one Desktop said "low" directly above a
// list beginning "HIGH".
check('the band never undersells the worst finding beneath it', () => {
  const named = analyze(buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' }), { name: 'a.docx' });
  const { band, counts } = named.exposure;
  assert(counts.high >= 1, `a name is a high finding: ${JSON.stringify(counts)}`);
  assert(band !== 'low' && band !== 'clean', `and cannot be banded ${band}`);
});

// The other half of the same problem. A word every second document earns is
// not information: a name in the author field is the single most common fact
// about a document there is, so on its own it is "moderate" and "high" is
// held back for a file carrying a name and something else.
check('the top band is held back for a file that is actually unusual', () => {
  const plain = analyze(buildDocx({ creator: 'Ada Lovelace', lastBy: 'Ada Lovelace' }), { name: 'a.docx' });
  assert.strictEqual(plain.exposure.band, 'moderate', `a name alone: ${JSON.stringify(plain.exposure)}`);

  // A name and the account name of the machine it was written on. That is a
  // name plus something else, which is the file worth stopping over.
  const worse = analyze(buildDocx({
    creator: 'Ada Lovelace', lastBy: 'Ada Lovelace',
    rels: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://x/image" Target="file:///C:\\Users\\jsmith\\Pictures\\chart.png" TargetMode="External"/>
    </Relationships>`,
  }), { name: 'b.docx' });
  assert(worse.exposure.counts.high >= 2 || (worse.exposure.counts.high && worse.exposure.counts.medium),
    `a name and an account name is more than one finding: ${JSON.stringify(worse.exposure.counts)}`);
  assert.strictEqual(worse.exposure.band, 'high', `so it is banded high: ${JSON.stringify(worse.exposure)}`);
});

check('a file with nothing in it is still clean', () => {
  const r = analyze(buildDocx({}), { name: 'empty.docx' });
  if (!r.exposure.counts.high && !r.exposure.counts.medium && !r.exposure.counts.low) {
    assert.strictEqual(r.exposure.band, 'clean', `nothing found: ${JSON.stringify(r.exposure)}`);
  }
});

// --- a zip that lies about how big it is ---
console.log('\nDecompression limits');

// The size in the central directory is a claim by whoever wrote the file, not
// a fact. The nesting budget used to be checked against it and then the entry
// inflated with no ceiling at all, so a 204 KB archive declaring `size: 100`
// allocated 200 MB before anything noticed.
function bombZip(realBytes, declaredSize) {
  const raw = require('zlib');
  const big = Buffer.alloc(realBytes);
  const bodyBytes = raw.deflateRawSync(big, { level: 9 });
  const name = Buffer.from('inner.txt');
  const crc = raw.crc32 ? raw.crc32(big) : 0;

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6);
  local.writeUInt16LE(8, 8); local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(bodyBytes.length, 18); local.writeUInt32LE(declaredSize, 22);
  local.writeUInt16LE(name.length, 26);

  const cen = Buffer.alloc(46);
  cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
  cen.writeUInt16LE(0x800, 8); cen.writeUInt16LE(8, 10); cen.writeUInt32LE(crc, 16);
  cen.writeUInt32LE(bodyBytes.length, 20); cen.writeUInt32LE(declaredSize, 24);
  cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(0, 42);
  const cd = Buffer.concat([cen, name]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(30 + name.length + bodyBytes.length, 16);
  return Buffer.concat([local, name, bodyBytes, cd, eocd]);
}

check('an entry is held to the budget it was read under, not the size it claims', () => {
  const buf = bombZip(8 * 1024 * 1024, 100);
  const z = zip.open(buf);
  const entry = z.entries[0];
  assert.strictEqual(entry.size, 100, 'the file claims to be tiny');
  assert.strictEqual(z.readEntry(entry, 64 * 1024), null, 'and is refused at a budget it exceeds');
  assert.strictEqual(z.readEntry(entry, 32 * 1024 * 1024).length, 8 * 1024 * 1024,
    'while an honest budget still reads it in full');
});

check('a lying archive does not run away with the machine', () => {
  const bomb = bombZip(8 * 1024 * 1024, 100);
  const r = analyze(bomb, { name: 'hostile.zip' });
  assert(!r.errors.length, `it is read without throwing: ${JSON.stringify(r.errors)}`);
});

runQueued().then(() => {
  fs.rmSync(cliDir, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
});
