'use strict';
// Word/Excel/PowerPoint (.docx/.xlsx/.pptx) and their macro-enabled twins.
const X = require('./xml');
const image = require('./image');
const { looksIdentifying, harvestStrings, usernameFromPath, decodeTarget } = require('./report');

const KIND_BY_EXT = {
  docx: 'Word document', docm: 'Word document (macro-enabled)', dotx: 'Word template', dotm: 'Word template (macro-enabled)',
  xlsx: 'Excel workbook', xlsm: 'Excel workbook (macro-enabled)', xltx: 'Excel template', xlsb: 'Excel binary workbook',
  pptx: 'PowerPoint presentation', pptm: 'PowerPoint presentation (macro-enabled)', ppsx: 'PowerPoint slideshow', potx: 'PowerPoint template',
};

function parse(zip, report) {
  const ext = report.file.ext;
  report.formatFamily = 'ooxml';
  report.format = `${KIND_BY_EXT[ext] || 'Office document'} (.${ext})`;
  const names = zip.names();
  const app = report.app = ext.startsWith('doc') || ext.startsWith('dot') ? 'word'
    : ext.startsWith('xl') ? 'excel'
    : ext.startsWith('p') ? 'powerpoint' : 'word';

  core(zip, report);
  appProps(zip, report, app);
  customProps(zip, report);
  addIns(zip, report, names);
  if (app === 'word') word(zip, report);
  if (app === 'excel') excel(zip, report);
  if (app === 'powerpoint') powerpoint(zip, report);
  relationships(zip, report);
  embeddedMedia(zip, report, names);
  packaging(zip, report, names);

  // Two depths, described so the choice can be made before it is taken. The
  // difference is not how much comes out but what it costs: everything the
  // lighter one removes is free, and the thorough one trades a working
  // citation link and a registered add-in for the document's own history.
  const identityActions = [
    'Clear author, last-saved-by, company and manager',
    'Remove custom and SharePoint properties, and the account addresses behind comments',
    'Rename everyone in tracked changes and comments to "Author"',
    'Reset the template path, which often carries an account name',
    'Strip the camera and location data from the photos inside',
    'Flatten the timestamps stored on every part inside the file',
  ];
  report.scrub = {
    supported: true,
    reason: null,
    levels: {
      identity: {
        label: 'Who wrote it',
        summary: 'Takes out the names, the addresses and the account details. Nothing it removes changes what the document says, how it behaves, or what it can still do.',
        actions: identityActions,
        leaves: retained(report, 'identity'),
      },
      history: {
        label: 'Who wrote it, when, and how',
        summary: 'Also takes out the dates, the editing time and the record of how the text was built up. A live citation link stops resolving, and the add-ins registered against the document go with it.',
        actions: null, // the full list, below
        leaves: retained(report, 'history'),
      },
    },
    actions: [
      'Clear author, last-saved-by, company, manager, title, subject and keywords',
      'Remove the created, modified and last-printed dates',
      'Reset editing time, revision count and template path',
      'Remove the editing-session IDs that record how the text was built up',
      'Remove custom and SharePoint properties, and the account addresses behind comments',
      'Rename everyone in tracked changes and comments to "Author"',
      'Remove the Office add-ins recorded against the document',
      'Empty the citation-manager field codes that carry account and library IDs',
      'Remove the stored list of headings, sheet names and slide titles',
      'Flatten the timestamps stored on every part inside the file',
    ],
    leaves: retained(report),
  };
  report.scrub.levels.history.actions = report.scrub.actions;
  return report;
}

// What a cleaned copy will still be carrying, and why.
//
// The cleaner rewrites the parts that describe a document and never the parts
// that are the document. That line is what lets it promise the copy still
// opens and still says what you wrote, and it is not going to move. But
// "19 things removed" reads as "done", and on a file like a marked-up draft
// the most revealing things left are the ones it deliberately did not touch.
// Naming them before the button is pressed is the honest version.
//
// Only what this file actually has is listed; a document with none of it
// says nothing.
function retained(report, level = 'history') {
  const out = [];
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  // The lighter clean leaves the whole record of when the work happened and
  // how it was built up. That is the trade it exists to make, and it has to
  // be said before the button is pressed rather than found afterwards.
  if (level === 'identity') {
    out.push('The created and modified dates, the editing time, and the editing-session ids that record how the text was built up.');
    out.push('The title, subject and keywords, which describe the work rather than the worker.');
    if (report.tools.length) out.push('The add-ins registered against the document, and any live citation links, both of which keep working.');
  }
  if (report.hasTrackedChanges) {
    out.push('The tracked changes, including the text that was deleted. Everyone in them is renamed to “Author”, but the edits themselves stay: accepting them rewrites the document.');
  }
  if (report.hasComments) {
    out.push('The comments and everything they say. The names on them go; the remarks do not.');
  }
  if (report.hiddenRuns) {
    out.push(`${count(report.hiddenRuns, 'run', 'runs')} of hidden text. It is still writing, even though nothing shows it.`);
  }
  if (report.hasMacros) {
    out.push('The macro project. That is code, and removing it would change what the file does when somebody opens it.');
  }
  if (report.localLinks) {
    out.push(`${count(report.localLinks, 'link', 'links')} holding a full path to a computer or network. The path is the whole point of the link, so shortening it would break it.`);
  }
  // An address somebody typed into the page is the document, not a field
  // Office filled in behind them. Cleaning stops at that line, and a reader
  // who has just been told the names are gone needs to know this one is not:
  // "Lead contact: r.iyengar@…" survives every depth of clean there is.
  const typedIn = report.emails.filter((e) => /document parts|file contents/i.test(e.source || ''));
  if (typedIn.length) {
    out.push(`${count(typedIn.length, 'email address', 'email addresses')} written into the text itself, such as ${typedIn[0].address}. Somebody typed that; Office did not record it, and removing it would rewrite the page.`);
  }
  return out;
}

// docProps/core.xml — the fields Word shows you in File > Info.
function core(zip, report) {
  const xml = zip.readText('docProps/core.xml');
  if (!xml) { report.note('This file has no standard properties part, which Word always writes. It was probably produced by a script or an export, not by Office itself.'); return; }
  const g = (t) => X.text(xml, t);
  const creator = g('dc:creator');
  const lastBy = g('cp:lastModifiedBy');

  report.person(creator, 'Created by', 'docProps/core.xml');
  report.person(lastBy, 'Last saved by', 'docProps/core.xml');
  report.time('Created', g('dcterms:created'), 'docProps/core.xml');
  report.time('Last modified', g('dcterms:modified'), 'docProps/core.xml');
  report.time('Last printed', g('cp:lastPrinted'), 'docProps/core.xml');
  report.effort.revisions = num(g('cp:revision'));

  report.group('Document properties', [
    row('Title', g('dc:title'), 'The title field, which is often left as the first line of an old template.'),
    row('Subject', g('dc:subject')),
    row('Author', creator, 'Whoever the copy of Word was registered to when the file was first saved.'),
    row('Last saved by', lastBy, 'The account that pressed save most recently. Different from the author means the file changed hands.'),
    row('Keywords', g('cp:keywords')),
    row('Category', g('cp:category')),
    row('Comments', g('dc:description')),
    row('Content status', g('cp:contentStatus')),
    row('Revision number', report.effort.revisions, 'How many times the file has been saved. Word increments this on every save.'),
    row('Version', g('cp:version')),
  ]);
}

// docProps/app.xml — the counters, including the editing clock.
function appProps(zip, report, app) {
  const xml = zip.readText('docProps/app.xml');
  if (!xml) return;
  const g = (t) => X.text(xml, t);
  const minutes = num(g('TotalTime'));
  const company = g('Company');
  const manager = g('Manager');
  const template = g('Template');

  report.effort.minutes = minutes;
  report.producer = g('Application') || report.producer;
  report.stats.words = num(g('Words'));
  report.stats.pages = num(g('Pages'));
  report.stats.paragraphs = num(g('Paragraphs'));
  report.stats.lines = num(g('Lines'));
  report.stats.characters = num(g('Characters'));
  report.stats.slides = num(g('Slides'));
  report.stats.notes = num(g('Notes'));
  report.stats.hiddenSlides = num(g('HiddenSlides'));

  if (company) report.org(company, 'docProps/app.xml');
  report.person(manager, 'Listed as manager', 'docProps/app.xml');
  if (template && template !== 'Normal.dotm' && template !== 'Normal' && template !== 'Normal.dot') {
    report.path(template, 'template', 'docProps/app.xml');
  }

  const version = g('AppVersion');
  report.appVersion = version || null;
  // Word writes its own XML with double-quoted declarations. Python's lxml,
  // which is what most document-generating scripts sit on, uses single
  // quotes. On its own that proves nothing; alongside other signs it says
  // which toolchain assembled the package.
  report.xmlQuoting = /<\?xml[^>]*version='/.test(xml) ? 'single' : 'double';
  report.group('Application and counters', [
    row('Written with', report.producer, 'The program that last saved this file, as the file itself reports it.'),
    row('Version', version, 'Internal version number of that program.'),
    row('Editing time', minutes != null ? `${minutes} minutes` : null, 'Minutes the document was open and being edited, totalled across every session. Word only counts time in the foreground.'),
    row('Template', template, 'The template this document was built from. When it is a full path, it can name a person or a company file server.'),
    row('Company', company, 'Taken from the Office installation, not typed by the author.'),
    row('Manager', manager),
    row('Pages', report.stats.pages),
    row('Words', report.stats.words),
    row('Characters', report.stats.characters),
    row('Paragraphs', report.stats.paragraphs),
    row('Lines', report.stats.lines),
    row('Slides', report.stats.slides),
    row('Speaker notes', report.stats.notes),
    row('Hidden slides', report.stats.hiddenSlides),
    row('Document security', securityLabel(num(g('DocSecurity')))),
  ]);

  // "Titles of parts" lists sheet names, slide titles or heading text.
  const titles = X.text(xml, 'TitlesOfParts');
  if (titles) {
    const vals = (titles.match(/<vt:lpstr>([\s\S]*?)<\/vt:lpstr>/g) || [])
      .map((s) => X.decodeEntities(s.replace(/<[^>]+>/g, '')).trim())
      .filter(Boolean);
    if (vals.length) {
      report.group(app === 'excel' ? 'Sheet and range names' : app === 'powerpoint' ? 'Slide titles' : 'Headings recorded in the file',
        [row('Listed', vals.join(' · '), 'Word, Excel and PowerPoint keep an outline of the content here. It survives even if you delete the content itself.')],
        { collapsed: true });
    }
  }
}

// Office add-ins from the store leave their identity in the package: a task
// pane definition and a webextension part naming the add-in by its store ID.
// The IDs are stable, so the ones worth naming are named and the rest are
// reported honestly as an add-in nobody here recognises.
// Only IDs seen in real files belong here. An add-in carries a different ID
// per store it was installed from, so one add-in can have several.
const ADDIN_IDS = {
  'f518cb36-c901-4d52-a9e7-4331342e485d': 'Grammarly',  // EXCatalog
  'wa200001011': 'Grammarly',                            // Office marketplace
};

// Citation managers write their state into field codes in the body text.
const CITATION_FIELDS = [
  { re: /ZOTERO_(?:ITEM|BIBL)|CSL_CITATION/i, name: 'Zotero' },
  { re: /\bMENDELEY_(?:CITATION|BIBLIOGRAPHY)\b/i, name: 'Mendeley' },
  { re: /\bEN\.CITE\b|\bEN\.REFLIST\b|EndNote/i, name: 'EndNote' },
  { re: /\bREFWORKS\b/i, name: 'RefWorks' },
  { re: /\bPAPERS2?_CITATION\b/i, name: 'Papers' },
];

function addIns(zip, report, names) {
  const rows = [];

  for (const name of names) {
    if (!/webextension\d*\.xml$/i.test(name) || /\.rels$/i.test(name)) continue;
    const xml = zip.readText(name);
    if (!xml) continue;
    // Alternate references are the same add-in listed under another store's
    // ID, so counting them would report one add-in twice under two names.
    const primary = xml.replace(/<we:alternateReferences\b[\s\S]*?<\/we:alternateReferences>/g, '');
    for (const m of primary.matchAll(/<we:reference\b([^>]*)\/?>/g)) {
      const id = (/\bid="([^"]+)"/.exec(m[1]) || [])[1];
      if (!id) continue;
      const version = (/\bversion="([^"]*)"/.exec(m[1]) || [])[1];
      const known = ADDIN_IDS[id.toLowerCase()];
      report.tool(known || `An unrecognised Office add-in`, 'addin',
        known
          ? `Installed from the Office store${version ? `, version ${version}` : ''}.`
          : `Store ID ${id}${version ? `, version ${version}` : ''}.`,
        name);
      rows.push(row(known || 'Add-in (unrecognised)', `${id}${version ? ` · version ${version}` : ''}`,
        'Office records every add-in that has been opened against the document, whether or not it changed anything.'));
    }
  }

  // Grammarly also stamps the document properties, which survives even when
  // the add-in part is stripped.
  const custom = zip.readText('docProps/custom.xml') || '';
  if (/grammarly/i.test(custom)) {
    report.tool('Grammarly', 'writing',
      'Its document ID is stored in the file properties.', 'docProps/custom.xml');
  }

  // Citation managers, from the field codes they leave in the body.
  const doc = zip.readText('word/document.xml') || '';
  const fields = [...doc.matchAll(/<w:instrText[^>]*>([\s\S]*?)<\/w:instrText>/g)].map((m) => m[1]).join(' ');
  for (const c of CITATION_FIELDS) {
    if (c.re.test(fields)) {
      report.tool(c.name, 'citation', 'Its citation fields are embedded in the text.', 'word/document.xml');
    }
  }
  // Word's own bibliography, which is a different thing from an add-in.
  for (const name of names) {
    if (!/^customXml\/item\d*\.xml$/i.test(name)) continue;
    if (/<b:Sources\b/.test(zip.readText(name) || '')) {
      report.tool('Word’s own citation manager', 'citation',
        'A source list is stored inside the document.', name);
      break;
    }
  }

  if (rows.length) report.group('Add-ins used on this document', rows, { collapsed: true });
}

// Add-ins keep their own bookkeeping in here. Those fields are still listed,
// but they are not what the warning about hand-added properties is about.
const TOOL_PROP_RE = /^(grammarly|zotero|mendeley|endnote|refworks)[_.]?/i;

function customProps(zip, report) {
  const xml = zip.readText('docProps/custom.xml');
  if (!xml) return;
  const rows = [];
  let byHand = 0;
  const re = /<property\b[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/property>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const name = X.decodeEntities(m[1]);
    const value = X.stripTags(m[2]);
    if (!value) continue;
    rows.push(row(name, value));
    if (TOOL_PROP_RE.test(name)) continue;
    byHand++;
    if (/mail|smtp|upn/i.test(name)) report.email(value, 'docProps/custom.xml');
    if (/author|owner|editor|user|creator|manager/i.test(name) && looksIdentifying(value)) {
      report.person(value, `Custom property "${name}"`, 'docProps/custom.xml');
    }
  }
  if (rows.length) report.group('Custom properties', rows, { collapsed: true });
  if (byHand) {
    report.leak('low', 'Custom properties are attached to this file',
      `${byHand} extra field${byHand === 1 ? '' : 's'} that a person or a system added by hand. These often come from a document management system and can name people, clients, matter numbers or internal categories.`,
      'docProps/custom.xml',
      'Check them under File > Info > Properties > Advanced Properties > Custom.');
  }
}

// SharePoint and other systems bolt their own metadata on as customXml parts.
function sharePoint(zip, report, names) {
  const parts = names.filter((n) => /^customXml\/item\d*\.xml$/i.test(n));
  const rows = [];
  for (const p of parts) {
    const xml = zip.readText(p);
    if (!xml) continue;
    const found = harvestStrings(xml);
    found.emails.forEach((e) => { report.email(e, p); rows.push(row('Email address', e)); });
    const users = X.allAttrs(xml, 'UserInfo', 'DisplayName');
    users.forEach((u) => report.person(u, 'Named in embedded system data', p));
    const nameTags = ['DisplayName', 'Editor', 'Author', 'UserName'];
    for (const t of nameTags) {
      const v = X.text(xml, t);
      if (v && looksIdentifying(v)) { report.person(v, 'Named in embedded system data', p); rows.push(row(t, v)); }
    }
  }
  if (rows.length) report.group('Embedded system data', rows, { collapsed: true });
}

// How the words got into the document.
//
// Word stamps every run of text with the ID of the editing session that put
// it there (w:rsidR), falling back to the paragraph's w:rsidRDefault. Text
// typed over days is spread thinly across many of those IDs. Text that was
// pasted, imported or written by a program arrives all at once and lands
// under one. Measuring the spread is far more informative than counting the
// IDs, which is what the old "editing sessions" figure did.
function textDeposit(doc) {
  const byId = new Map();
  let chars = 0;

  for (const para of doc.matchAll(/<w:p(?:\s([^>]*))?>([\s\S]*?)<\/w:p>/g)) {
    const paraAttrs = para[1] || '';
    const fallback = (/w:rsidRDefault="([0-9A-Fa-f]{4,8})"/.exec(paraAttrs)
      || /w:rsidR="([0-9A-Fa-f]{4,8})"/.exec(paraAttrs) || [])[1];

    for (const run of para[2].matchAll(/<w:r(?:\s([^>]*))?>([\s\S]*?)<\/w:r>/g)) {
      let text = 0;
      for (const t of run[2].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) text += t[1].length;
      if (!text) continue;

      const own = (/w:rsidR="([0-9A-Fa-f]{4,8})"/.exec(run[1] || '') || [])[1];
      const id = (own || fallback || '00000000').toUpperCase();
      byId.set(id, (byId.get(id) || 0) + text);
      chars += text;
    }
  }

  if (!chars) return { bodyChars: 0 };
  // A file whose session IDs have been stripped — by Word's own privacy
  // setting, or by MetaPeek's cleaned copy — has every run falling back to
  // the same placeholder. That is an absence of evidence, and reporting it
  // as "all the text arrived at once" would be exactly wrong.
  byId.delete('00000000');
  if (!byId.size) return { bodyChars: chars };
  const largest = Math.max(...byId.values());
  return {
    bodyChars: chars,
    textSessions: byId.size,
    largestBlockShare: Math.round((largest / chars) * 1000) / 1000,
    largestBlockChars: largest,
  };
}

function word(zip, report) {
  const doc = zip.readText('word/document.xml') || '';
  const settings = zip.readText('word/settings.xml') || '';

  // Revision Save IDs. Word mints one per editing session and never clears
  // the table, but the table is not a clean count of sittings: IDs travel
  // with pasted content, so work done in another document arrives with it.
  // Measuring how many are still attached to visible text gives the honest
  // lower bound alongside the recorded total.
  const rsids = X.allAttrs(settings, 'rsid', 'val');
  const uniqueRsids = new Set(rsids.map((r) => r.toUpperCase()));
  const usedRsids = new Set();
  for (const m of doc.matchAll(/w:rsid(?:R|RDefault|RPr|P|Tr|Del|Sect)?="([0-9A-Fa-f]{4,8})"/g)) {
    const v = m[1].toUpperCase();
    if (v !== '00000000') usedRsids.add(v);
  }
  report.effort.sessions = uniqueRsids.size || null;
  report.effort.sessionsInText = usedRsids.size || null;
  report.rsids = [...uniqueRsids];
  const rsidRoot = X.attrOf(settings, 'rsidRoot', 'val');

  // The count of sessions says little. Where the text sits across them says
  // a great deal, so the deposit measurement is what gets reported.
  Object.assign(report.effort, textDeposit(doc));

  // Word can be told to strip identifying data on every save, which also
  // clears the RSID table. Without this, a scrubbed file looks machine-made.
  report.privacyStripped = /<w:removePersonalInformation\b/.test(settings);
  if (report.privacyStripped) {
    report.note('This document is set to remove personal information every time it is saved, so the editing history and author names have been cleared by Word itself.');
  }

  trackedChanges(doc, report, 'word/document.xml');
  comments(zip, report);
  people(zip, report);

  const hidden = X.count(doc, 'vanish');
  const trackingOn = /<w:trackChanges\b/.test(settings);
  const protection = X.elements(settings, 'documentProtection')[0];
  const attached = X.attrOf(settings, 'attachedTemplate', 'id');

  if (hidden > 0) {
    report.hiddenRuns = hidden;
    report.leak('medium', 'The document contains hidden text',
      `${hidden} run${hidden === 1 ? ' is' : 's are'} formatted as hidden. Hidden text does not print or display, but every word of it is stored in the file and anyone can switch it back on.`,
      'word/document.xml',
      'In Word, turn on the ¶ button to reveal hidden text, then delete it properly.');
  }
  if (trackingOn) {
    report.note('Track Changes is currently switched on, so further edits will keep being recorded.');
  }

  report.group('Word internals', [
    row('Editing sessions recorded', uniqueRsids.size || null, 'The size of the revision-save-ID table. It counts sessions that produced text now in the file, sessions whose text was later deleted, and sessions inherited from documents this content was pasted from, so treat it as an upper bound rather than a count of sittings.'),
    row('Sessions still visible in the text', usedRsids.size || null, 'How many of those IDs are actually attached to text that survives in the document.'),
    row('First session ID', rsidRoot, 'The ID of the first editing session. It is not shared by documents that merely swapped content, so a match here is strong evidence of a common original.'),
    row('Track Changes', trackingOn ? 'On' : 'Off'),
    row('Editing restricted', protection ? `${protection.attrs.edit || 'yes'} (${protection.attrs.enforcement === '1' ? 'enforced' : 'not enforced'})` : null,
      'A restriction set in Word. It is a courtesy lock, not encryption, and does not protect the contents.'),
    row('Attached template link', attached ? 'Yes' : null),
    row('Hidden text runs', hidden || null),
  ]);

  // Fonts hint at the machine that wrote the file.
  const fontTable = zip.readText('word/fontTable.xml');
  if (fontTable) {
    const fonts = X.allAttrs(fontTable, 'font', 'name').filter(Boolean);
    if (fonts.length) report.group('Fonts referenced', [row('Fonts', fonts.join(', '), 'Fonts the document expects. Unusual ones can indicate the operating system or the software used.')], { collapsed: true });
  }
}

// Every element Word uses to record a revision. w:ins and w:del are the
// insertions and deletions themselves; the *Change ones record a formatting
// change to a run, paragraph, section, table, row or cell. All of them carry
// w:author, and all but a few carry w:date.
const REVISION_ELEMENTS = 'ins|del|moveFrom|moveTo|rPrChange|pPrChange|sectPrChange'
  + '|tblPrChange|trPrChange|tcPrChange|customXmlInsRangeStart|cellIns|cellDel';

// Capture the whole opening tag, then read the attributes out of it by name.
// Picking two attributes straight out of one pattern does not work here: a
// greedy run between them swallows the second, which silently left every
// tracked change undated.
const REVISION_RE = new RegExp(`<w:(?:${REVISION_ELEMENTS})\\b([^>]*)>`, 'g');

// Counts the revisions in a part, groups them by author, and measures how
// many words each person put in or took out. Returns nothing; everything it
// finds goes onto the report.
function trackedChanges(xml, report, source) {
  const authors = new Map();
  let count = 0;
  for (const m of xml.matchAll(REVISION_RE)) {
    // attr1 has already decoded the entities in whatever it returns.
    const name = X.attr1(m[1] || '', 'w:author');
    if (name == null) continue;
    count++;
    const date = X.attr1(m[1] || '', 'w:date');
    const rec = authors.get(name) || { count: 0, first: null, last: null };
    rec.count++;
    // The dates are ISO 8601 with a trailing Z, so string order is time order.
    if (date) {
      if (!rec.first || date < rec.first) rec.first = date;
      if (!rec.last || date > rec.last) rec.last = date;
    }
    authors.set(name, rec);
  }
  if (!count) return;
  report.hasTrackedChanges = true;

  // Words actually added and removed, per person. Unlike the editing clock,
  // this is measured text rather than an estimate.
  const words = new Map();
  const blockRe = /<w:(ins|del|moveTo|moveFrom)\b([^>]*)>([\s\S]*?)<\/w:\1>/g;
  let b;
  while ((b = blockRe.exec(xml))) {
    const kind = b[1];
    const author = X.attr1(b[2] || '', 'w:author');
    if (!author) continue;
    const textTag = kind === 'del' || kind === 'moveFrom' ? 'delText' : 't';
    const chunks = b[3].match(new RegExp(`<w:${textTag}\\b[^>]*>([\\s\\S]*?)</w:${textTag}>`, 'g')) || [];
    const n = chunks
      .map((c) => X.stripTags(c))
      .join(' ')
      .split(/\s+/)
      .filter(Boolean).length;
    if (!n) continue;
    const rec = words.get(author) || { added: 0, deleted: 0 };
    if (kind === 'del' || kind === 'moveFrom') rec.deleted += n; else rec.added += n;
    words.set(author, rec);
  }

  const rows = [];
  for (const [name, rec] of authors) {
    report.person(name, 'Made tracked edits', source);
    const w = words.get(name) || { added: 0, deleted: 0 };
    report.contribution(name, { changes: rec.count, added: w.added, deleted: w.deleted });
    const parts = [`${rec.count} change${rec.count === 1 ? '' : 's'}`];
    if (w.added) parts.push(`${w.added} word${w.added === 1 ? '' : 's'} added`);
    if (w.deleted) parts.push(`${w.deleted} word${w.deleted === 1 ? '' : 's'} removed`);
    if (rec.last) parts.push(`last on ${rec.last.slice(0, 10)}`);
    rows.push(row(name, parts.join(', ')));
    if (rec.first) report.time('First tracked edit', rec.first, source, `by ${name}`);
    if (rec.last) report.time('Last tracked edit', rec.last, source, `by ${name}`);
  }
  report.trackedWords = [...words.values()].reduce((a, w) => ({ added: a.added + w.added, deleted: a.deleted + w.deleted }), { added: 0, deleted: 0 });
  report.group('Tracked changes still in the file', rows);
  report.leak('high', 'Tracked changes are still stored in this file',
    `${count} edit${count === 1 ? '' : 's'} from ${authors.size} ${authors.size === 1 ? 'person' : 'people'} ${authors.size === 1 ? 'is' : 'are'} recorded, including the text that was deleted. Accepting changes in the view does not remove them; they stay in the file until the changes are accepted and the file is saved.`,
    source,
    'In Word: Review > Changes > Accept All Changes, then save. Check Review > Tracking is off before sending.');
}

function comments(zip, report) {
  const xml = zip.readText('word/comments.xml');
  if (!xml) return;
  const els = X.elements(xml, 'comment');
  if (!els.length) return;
  report.hasComments = true;
  const rows = [];
  const byAuthor = new Map();
  for (const el of els) {
    const a = el.attrs.author;
    if (!a) continue;
    byAuthor.set(a, (byAuthor.get(a) || 0) + 1);
    report.person(a, 'Left comments', 'word/comments.xml');
    if (el.attrs.date) report.time('Comment written', el.attrs.date, 'word/comments.xml', `by ${a}`);
  }
  for (const [a, n] of byAuthor) rows.push(row(a, `${n} comment${n === 1 ? '' : 's'}`));
  report.group('Comment authors', rows);
  report.leak('high', 'Comments are still in the file',
    `${els.length} comment${els.length === 1 ? '' : 's'} from ${byAuthor.size} ${byAuthor.size === 1 ? 'person' : 'people'}. Comments are frequently blunt, and they travel with the document even when the comment pane is closed.`,
    'word/comments.xml',
    'In Word: Review > Comments > Delete > Delete All Comments in Document.');
}

// word/people.xml maps comment authors to their real accounts. Each
// <w15:person> carries the display name as an attribute and wraps a
// <w15:presenceInfo> holding the sign-in address, so the pairing has to come
// from inside each block: presenceInfo is optional, and matching two flat
// lists by position puts one person's name against the next one's address as
// soon as anybody is missing theirs. The person element is self-closing when
// there is no presence information, hence the two alternatives.
const PERSON_RE = /<(?:[\w.-]+:)?person\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?person>)/g;

function people(zip, report) {
  const xml = zip.readText('word/people.xml');
  if (!xml) return;
  const rows = [];
  for (const m of xml.matchAll(PERSON_RE)) {
    const name = X.attr1(m[1] || '', 'author');
    const id = m[2] ? X.attrOf(m[2], 'presenceInfo', 'userId') : null;
    if (name) report.person(name, 'Identified account', 'word/people.xml');
    if (id) {
      report.email(id, 'word/people.xml');
      rows.push(row(name || 'Account', id));
    }
  }
  if (rows.length) {
    report.group('Accounts behind the comments', rows);
    report.leak('high', 'Work or school account addresses are stored in the file',
      'Word records the sign-in address of everyone who commented, so it can show their presence. These are usually real corporate email addresses.',
      'word/people.xml',
      'Deleting all comments removes this part along with them.');
  }
}

function excel(zip, report) {
  const wb = zip.readText('xl/workbook.xml');
  if (!wb) return;
  const sheets = X.elements(wb, 'sheet');
  const hidden = sheets.filter((s) => s.attrs.state === 'hidden' || s.attrs.state === 'veryHidden');
  report.stats.sheets = sheets.length;

  report.group('Workbook', [
    row('Sheets', sheets.map((s) => s.attrs.name).filter(Boolean).join(' · ')),
    row('Hidden sheets', hidden.length ? hidden.map((s) => `${s.attrs.name}${s.attrs.state === 'veryHidden' ? ' (very hidden)' : ''}`).join(' · ') : null,
      'Hidden sheets are still fully readable by anyone who unhides them. "Very hidden" ones can only be revealed through the macro editor, which is why they are often forgotten.'),
    row('Date system', /date1904="1"/.test(wb) ? '1904 (Mac)' : '1900 (Windows)', 'Excel counts dates from a different zero point on old Macs. This hints at where the workbook started life.'),
  ]);

  if (hidden.length) {
    report.leak('medium', `${hidden.length} hidden sheet${hidden.length === 1 ? '' : 's'} in this workbook`,
      `Hidden sheets keep all of their data. ${hidden.map((s) => `"${s.attrs.name}"`).join(', ')} ${hidden.length === 1 ? 'is' : 'are'} hidden but intact, and often holds the working numbers behind the presentable ones.`,
      'xl/workbook.xml',
      'Right-click any sheet tab and choose Unhide to see what is there before you send the file.');
  }

  const external = zip.names().filter((n) => n.startsWith('xl/externalLinks/'));
  if (external.length) {
    report.leak('medium', 'This workbook links to other files',
      'Formulas point at workbooks that live somewhere else. The stored link includes the full path, which usually names a person, a drive or a server.',
      'xl/externalLinks/',
      'Data > Queries & Connections > Edit Links to see and break them.');
    for (const n of external) {
      const x = zip.readText(n) || '';
      X.allAttrs(x, 'Relationship', 'Target').forEach((t) => report.path(t, 'external link', n));
    }
  }
  // A defined name is a label bound to a range, and the range it points at is
  // the half worth showing: it can name another workbook, a drive letter or a
  // server. The target is the element's text content rather than an
  // attribute, so it has to be read out of the whole element. Listing the
  // labels alone put nothing in the value column, and a row with no value is
  // dropped by report.group, which meant this table never appeared at all.
  const defined = [...wb.matchAll(/<(?:[\w.-]+:)?definedName\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?definedName>/g)]
    .map((m) => ({ name: X.attr1(m[1] || '', 'name'), target: X.stripTags(m[2]) }))
    .filter((d) => d.name);
  if (defined.length) {
    report.group('Named ranges',
      defined.map((d) => row(d.name, d.target || 'no target')),
      { collapsed: true });
  }
}

function powerpoint(zip, report) {
  const names = zip.names();
  const slides = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  const notes = names.filter((n) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n));
  report.stats.slides = report.stats.slides || slides.length;

  let noteText = 0;
  const noteSamples = [];
  for (const n of notes) {
    const t = X.stripTags(zip.readText(n) || '');
    if (t.length > 3) {
      noteText++;
      if (noteSamples.length < 3) noteSamples.push(t.slice(0, 120));
    }
  }

  const pres = zip.readText('ppt/presentation.xml') || '';
  const hiddenSlides = slides.filter((n) => /show="0"/.test(zip.readText(n) || '')).length;

  report.group('Presentation', [
    row('Slides', slides.length),
    row('Slides with speaker notes', noteText || null, 'Speaker notes are stored in the file and are visible to anyone who opens it, even though they never appear on screen during the show.'),
    row('Hidden slides', hiddenSlides || null),
    row('Slide size', X.attrOf(pres, 'sldSz', 'cx') ? `${Math.round(+X.attrOf(pres, 'sldSz', 'cx') / 914400 * 100) / 100} × ${Math.round(+X.attrOf(pres, 'sldSz', 'cy') / 914400 * 100) / 100} in` : null),
  ]);

  if (noteText) {
    report.leak('medium', `${noteText} slide${noteText === 1 ? '' : 's'} carry speaker notes`,
      `Notes travel with the file. Sample: "${noteSamples[0]}${noteSamples[0] && noteSamples[0].length >= 120 ? '…' : ''}"`,
      'ppt/notesSlides/',
      'View > Notes Page to read them all, or use File > Info > Check for Issues > Inspect Document to strip them.');
  }
  if (hiddenSlides) {
    report.leak('low', `${hiddenSlides} hidden slide${hiddenSlides === 1 ? '' : 's'}`,
      'Hidden slides are skipped during the show but remain in the file in full.',
      'ppt/slides/', 'Right-click the slide thumbnail and choose Hide Slide to check what is hidden.');
  }
}

// Every part can declare relationships; external ones point outside the file.
function relationships(zip, report) {
  const relFiles = zip.names().filter((n) => n.endsWith('.rels'));
  const external = [];
  for (const rf of relFiles) {
    const xml = zip.readText(rf);
    if (!xml) continue;
    for (const rel of X.elements(xml, 'Relationship')) {
      const target = rel.attrs.Target;
      if (!target) continue;
      const isExternal = rel.attrs.TargetMode === 'External';
      if (!isExternal) continue;
      external.push({ target, type: (rel.attrs.Type || '').split('/').pop(), source: rf });
      if (/^mailto:/i.test(target)) report.email(target, rf);
      if (/^file:|^\\\\|^[A-Za-z]:\\/.test(target)) report.path(decodeTarget(target), 'linked file', rf);
    }
  }
  if (!external.length) return;

  const local = external.filter((e) => /^file:|^\\\\|^[A-Za-z]:\\/.test(e.target));
  const web = external.filter((e) => /^https?:/i.test(e.target));

  report.group('Links out of this file', external.slice(0, 60).map((e) => row(e.type || 'link', decodeTarget(e.target))), { collapsed: external.length > 12 });

  if (local.length) {
    report.localLinks = local.length;
    report.leak('high', 'The file points at locations on a computer or network',
      `${local.length} link${local.length === 1 ? '' : 's'} store a full path rather than a web address. Paths like these name user accounts, drive letters and internal servers: ${local.slice(0, 3).map((l) => decodeTarget(l.target)).join(', ')}`,
      local[0].source,
      'These usually come from linked images or "Link to File" pastes. Re-insert the item with Insert > Picture > Insert (not Link to File).');
  }
  if (web.length) {
    report.note(`${web.length} web link${web.length === 1 ? '' : 's'} recorded in the file.`);
  }
}

// Photos pasted into a document keep their EXIF, GPS included.
function embeddedMedia(zip, report, names) {
  const media = names.filter((n) => /\/(media|embeddings)\//i.test(n) || /^Pictures\//i.test(n));
  if (!media.length) return;
  const rows = [];
  let withExif = 0;
  const gps = [];
  const cameras = new Set();
  const embeddedFiles = [];

  for (const n of media) {
    if (/\/embeddings\//i.test(n)) { embeddedFiles.push(n); continue; }
    const buf = zip.read(n);
    if (!buf || buf.length < 32) continue;
    const meta = image.extract(buf);
    if (!meta || !meta.exif) continue;
    withExif++;
    const e = meta.exif;
    const bits = [];
    if (e.Make || e.Model) { const cam = [e.Make, e.Model].filter(Boolean).join(' '); cameras.add(cam); bits.push(cam); }
    if (e.DateTimeOriginal) bits.push(`taken ${String(e.DateTimeOriginal).slice(0, 10).replace(/:/g, '-')}`);
    if (e.Software) bits.push(e.Software);
    if (e.Artist) { report.person(e.Artist, 'Named in an embedded photo', n); bits.push(e.Artist); }
    if (e.GPSPosition) { gps.push({ file: n, ...e.GPSPosition }); bits.push(`GPS ${e.GPSPosition.lat}, ${e.GPSPosition.lon}`); }
    if (e.BodySerialNumber) bits.push(`serial ${e.BodySerialNumber}`);
    if (e.DateTimeOriginal) {
      const d = image.exifDate(e.DateTimeOriginal);
      if (d) report.time('Photo taken', d, n);
    }
    rows.push(row(n.split('/').pop(), bits.join(' · ')));
  }

  if (rows.length) report.group('Photos inside the document', rows, { collapsed: rows.length > 8 });

  if (gps.length) {
    report.leak('high', 'A photo in this document records where it was taken',
      `${gps.length} embedded image${gps.length === 1 ? '' : 's'} still carry GPS coordinates: ${gps.slice(0, 2).map((g) => `${g.lat}, ${g.lon}`).join(' and ')}. Pasting a phone photo into a document copies the location with it.`,
      gps[0].file,
      'Strip the photo before inserting it, or use the scrub button below.');
    report.gpsPoints = gps;
  }
  if (cameras.size) {
    report.leak('medium', 'Camera details are stored in the embedded photos',
      `The images name the device that took them: ${[...cameras].join(', ')}. Device model plus timestamp is enough to link separate documents to the same person.`,
      'media', 'Insert photos as a re-saved copy, or scrub the file.');
  }
  if (embeddedFiles.length) {
    report.leak('medium', `${embeddedFiles.length} whole file${embeddedFiles.length === 1 ? ' is' : 's are'} embedded inside this document`,
      'Objects pasted in from Excel or elsewhere keep their entire original contents, not just the part you can see. A chart pasted from a spreadsheet usually brings the whole spreadsheet with it.',
      embeddedFiles[0],
      'Paste as a picture instead of as an object when only the visible part matters.');
    report.group('Embedded files', embeddedFiles.map((n) => row(n.split('/').pop(), 'embedded object')), { collapsed: true });
  }
}

// The ZIP wrapper itself keeps timestamps, and they are easy to forget about.
function packaging(zip, report, names) {
  const stamps = zip.entries.map((e) => e.utcModified || e.modified).filter(Boolean);
  const distinct = new Set(stamps.map((d) => d.toISOString()));
  const earliest = stamps.length ? new Date(Math.min(...stamps.map((d) => +d))) : null;
  const latest = stamps.length ? new Date(Math.max(...stamps.map((d) => +d))) : null;

  report.packaging = {
    parts: names.length,
    distinctStamps: distinct.size,
    earliest: earliest ? earliest.toISOString() : null,
    latest: latest ? latest.toISOString() : null,
  };

  if (earliest && earliest.getUTCFullYear() > 1980) {
    report.time('Parts inside the file last written', latest, 'ZIP directory', 'timestamp on the internal parts');
  }

  const macros = names.some((n) => /vbaProject\.bin$/i.test(n));
  if (macros) {
    report.hasMacros = true;
    report.leak('medium', 'This file contains macros',
      'A VBA macro project is stored inside. Macros are real code and run with your permissions if you enable them. They are also a common place for a document to keep secrets, including passwords typed into the code.',
      'vbaProject.bin',
      'Only enable macros in a file you were expecting from someone you trust.');
  }

  report.group('Inside the file', [
    row('Parts', names.length, 'An Office file is a zip archive. This is how many pieces it was split into.'),
    row('Distinct internal timestamps', distinct.size, 'Word blanks these to 1 January 1980 on purpose, so a Word file shows one. Real dates here mean something other than Word packed the file.'),
    row('Earliest part', earliest ? earliest.toISOString() : null),
    row('Latest part', latest ? latest.toISOString() : null),
    row('Contains macros', macros ? 'Yes' : 'No'),
  ], { collapsed: true });

  sharePoint(zip, report, names);

  // Paths and addresses hiding anywhere in the text parts.
  let blob = '';
  for (const n of names) {
    if (!/\.(xml|rels)$/i.test(n)) continue;
    if (blob.length > 4_000_000) break;
    blob += zip.readText(n) || '';
  }
  const found = harvestStrings(blob);
  const allPaths = [...found.unc, ...found.winPaths, ...found.macPaths];
  for (const p of allPaths) {
    report.path(p, 'found in file contents', 'document parts');
    const u = usernameFromPath(p);
    if (u && looksIdentifying(u)) report.person(u, 'Username inside a stored file path', 'document parts');
  }
  for (const e of found.emails) report.email(e, 'document parts');
}

function securityLabel(v) {
  if (v == null) return null;
  const flags = [];
  if (v & 1) flags.push('password protected');
  if (v & 2) flags.push('read-only recommended');
  if (v & 4) flags.push('annotations locked');
  if (v & 8) flags.push('form fields locked');
  return flags.length ? flags.join(', ') : 'none';
}

function num(v) {
  if (v == null) return null;
  const n = parseInt(String(v).replace(/[^\d-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function row(label, value, explain) {
  return { label, value: value === 0 ? 0 : value || null, explain: explain || null };
}

module.exports = { parse, trackedChanges, row, num };
