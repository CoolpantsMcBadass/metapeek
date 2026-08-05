'use strict';
// RTF keeps its metadata in an \info group. It is plain text, so this is the
// one format where you can read the metadata in a text editor.
const { looksIdentifying, harvestStrings, usernameFromPath } = require('./report');
const { row } = require('./ooxml');

function parse(buf, report) {
  report.formatFamily = 'rtf';
  report.format = 'Rich Text Format (.rtf)';
  const text = buf.toString('latin1');

  const info = groupAfter(text, '\\info');
  // Each field is its own brace group: {\author Ada Lovelace}. A brace inside
  // the value is written escaped, so the pattern has to allow "\{" and "\}"
  // through rather than stopping at the first brace it sees. It did stop, and
  // a name like "Smith \{Jr\}" was dropped from the report altogether.
  const g = (tag) => {
    const m = new RegExp(`\\{\\\\${tag}\\s?((?:\\\\.|[^{}\\\\])*)\\}`).exec(info || '');
    return m ? unescapeRtf(m[1].trim()) : null;
  };
  const n = (ctrl) => {
    const m = new RegExp(`\\\\${ctrl}(-?\\d+)`).exec(info || '');
    return m ? parseInt(m[1], 10) : null;
  };

  const author = g('author');
  const operator = g('operator');
  report.person(author, 'Created by', '\\info group');
  report.person(operator, 'Last saved by', '\\info group');
  report.person(g('manager'), 'Listed as manager', '\\info group');
  if (g('company')) report.org(g('company'), '\\info group');

  report.time('Created', rtfTime(info, 'creatim'), '\\info group');
  report.time('Last modified', rtfTime(info, 'revtim'), '\\info group');
  report.time('Last printed', rtfTime(info, 'printim'), '\\info group');

  report.effort.minutes = n('edmins');
  report.effort.revisions = n('vern') || n('version');
  const generator = /\{\\\*\\generator ([^}]*)\}/.exec(text);
  report.producer = generator ? generator[1].trim() : null;
  report.stats.words = n('nofwords');
  report.stats.pages = n('nofpages');
  report.stats.characters = n('nofchars');

  report.group('Document properties', [
    row('Title', g('title')),
    row('Subject', g('subject')),
    row('Author', author),
    row('Last saved by', operator),
    row('Manager', g('manager')),
    row('Company', g('company')),
    row('Keywords', g('keywords')),
    row('Comments', g('doccomm')),
    row('Category', g('category')),
    row('Written with', report.producer, 'RTF files name the program that wrote them in a generator tag.'),
    row('Editing time', report.effort.minutes != null ? `${report.effort.minutes} minutes` : null, 'Minutes the document spent open and being edited.'),
    row('Save count', report.effort.revisions),
    row('Pages', report.stats.pages),
    row('Words', report.stats.words),
    row('Characters', report.stats.characters),
  ]);

  if (/\\\*\\pict/.test(text) && /\\emfblip|\\wmetafile/.test(text)) {
    report.note('This file contains embedded images stored in a Windows-specific picture format.');
  }
  if (/\{\\object/.test(text)) {
    report.leak('medium', 'Other files are embedded inside this document',
      'Objects pasted in from other programs keep their full original contents.',
      '\\object groups', 'Paste as a picture when only the visible part matters.');
  }

  const found = harvestStrings(text);
  for (const p of [...found.unc, ...found.winPaths, ...found.macPaths]) {
    report.path(p, 'found in file contents', 'RTF internals');
    const u = usernameFromPath(p);
    if (u && looksIdentifying(u)) report.person(u, 'Username inside a stored file path', 'RTF internals');
  }
  found.emails.forEach((e) => report.email(e, 'RTF internals'));

  report.scrub = {
    supported: false,
    reason: 'RTF is edited as text, and rewriting it reliably needs a full parser.',
    actions: ['Open it in Word and save as .docx, then scrub that copy here'],
  };
  return report;
}

// \creatim\yr2024\mo3\dy15\hr9\min41
function rtfTime(info, tag) {
  if (!info) return null;
  const i = info.indexOf(`\\${tag}`);
  if (i === -1) return null;
  const chunk = info.slice(i, i + 80);
  const get = (k) => { const m = new RegExp(`\\\\${k}(-?\\d+)`).exec(chunk); return m ? parseInt(m[1], 10) : null; };
  const y = get('yr');
  if (!y || y < 1970 || y > 2200) return null;
  return new Date(Date.UTC(y, (get('mo') || 1) - 1, get('dy') || 1, get('hr') || 0, get('min') || 0, 0));
}

// Return the text of the brace group that starts at a control word.
function groupAfter(text, ctrl) {
  const start = text.indexOf(ctrl);
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length && i < start + 20000; i++) {
    if (text[i] === '{' && text[i - 1] !== '\\') depth++;
    else if (text[i] === '}' && text[i - 1] !== '\\') { depth--; if (depth < 0) return text.slice(start, i); }
  }
  return text.slice(start, start + 4000);
}

function unescapeRtf(s) {
  return s.replace(/\\'([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u(-?\d+)\s?\??/g, (_, c) => String.fromCharCode(((+c) + 65536) % 65536))
    .replace(/\\([{}\\])/g, '$1')
    .trim();
}

module.exports = { parse };
