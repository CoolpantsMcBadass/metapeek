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
});

runQueued().then(() => {
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
});
