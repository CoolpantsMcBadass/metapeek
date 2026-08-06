'use strict';
// Is the black box a redaction, or a black box?
//
// Redacting a PDF properly means removing the text and then drawing over the
// gap. A great many "redacted" documents are the second half without the
// first: a filled rectangle painted on top of text that is still in the file,
// still selectable, still copied out by any PDF reader. The page looks
// redacted and the words are one Ctrl-C away.
//
// This reads the page description, which is a stack machine: operands are
// pushed and an operator consumes them. It tracks enough of that to place two
// things in the same coordinate space, the filled rectangles and the points
// where text starts, and reports the text that begins inside a dark box.
//
// Deliberately conservative, because both mistakes here are expensive. Telling
// somebody their redaction failed when it did not wastes a day; telling them
// it held when it did not can expose a name. So:
//   - only dark fills count. Shading behind a table cell is a rectangle with
//     text on it too, and it is not hiding anything.
//   - only the point where a run of text starts is tested, because glyph
//     widths need the font, so a line beginning outside a box and running
//     under it is missed rather than guessed at.
//   - text is reported as covered, never as recoverable, because whether it
//     can be read back out depends on the reader.

// A fill dark enough that text under it would not be legible.
const DARK = 0.2;

function grayOf(op, args) {
  if (op === 'g') return args[0];
  if (op === 'rg') return 0.299 * args[0] + 0.587 * args[1] + 0.114 * args[2];
  // CMYK: the K plate alone decides how dark this gets for our purposes, and
  // full ink on any plate is dark too.
  if (op === 'k') return (1 - Math.min(1, args[0] + args[1] + args[2])) * (1 - args[3]);
  return null;
}

// "sc" and "scn" set the colour in whatever space was selected by "cs", and
// plenty of real documents use nothing else. Missing them was expensive: the
// fill colour stayed at the black a page starts with, so every filled
// rectangle in the file read as a black box, and 16 of 149 ordinary PDFs on
// one Desktop were accused of hiding text.
//
// The operand count gives the space away well enough for this. A name operand
// means a pattern, whose colour cannot be read off the operands at all, and an
// unreadable colour has to count as not-dark: over-reporting here tells
// somebody their redaction failed when it did not.
function componentGray(args, sawName) {
  if (sawName) return null;
  if (args.length === 1) return grayOf('g', args);
  if (args.length === 3) return grayOf('rg', args);
  if (args.length === 4) return grayOf('k', args);
  return null;
}

// [a b c d e f] as PDF writes them, row-major with the translation last.
const IDENTITY = [1, 0, 0, 1, 0, 0];

function multiply(m, n) {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

// Split a content stream into operands and operators. Strings and inline
// images are stepped over rather than read: a string can hold anything,
// including text that looks like an operator.
function* tokens(s) {
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (c === '%') {                                  // comment to end of line
      while (i < n && s[i] !== '\n' && s[i] !== '\r') i++;
    } else if (c === '(') {
      let depth = 1;
      i++;
      while (i < n && depth) {
        if (s[i] === '\\') i++;
        else if (s[i] === '(') depth++;
        else if (s[i] === ')') depth--;
        i++;
      }
      yield { type: 'string' };
    } else if (c === '<' && s[i + 1] !== '<') {
      const end = s.indexOf('>', i);
      i = end === -1 ? n : end + 1;
      yield { type: 'string' };
    } else if (c === '<' || c === '[') {
      i += c === '<' ? 2 : 1;
      yield { type: 'open' };
    } else if (c === '>' || c === ']') {
      i += c === '>' ? 2 : 1;
      yield { type: 'close' };
    } else if (/\s/.test(c)) {
      i++;
    } else if (/[-+.\d]/.test(c)) {
      let j = i;
      while (j < n && /[-+.\d]/.test(s[j])) j++;
      yield { type: 'number', value: parseFloat(s.slice(i, j)) || 0, start: i, end: j };
      i = j;
    } else if (c === '/') {
      let j = i + 1;
      while (j < n && !/[\s/<>[\]()]/.test(s[j])) j++;
      yield { type: 'name' };
      i = j;
    } else {
      let j = i;
      while (j < n && /[A-Za-z*'"]/.test(s[j])) j++;
      if (j === i) { i++; continue; }
      yield { type: 'op', value: s.slice(i, j), start: i, end: j };
      i = j;
    }
  }
}

// The rectangles and the places text starts, both in page space.
function scanContent(content) {
  const boxes = [];
  const texts = [];

  let ctm = IDENTITY;
  const stack = [];
  let fillGray = 0;                 // PDF starts with black
  let tm = IDENTITY;
  let tlm = IDENTITY;
  let pending = [];                 // rectangles on the current path
  let args = [];
  let spans = [];                   // where each operand sits in the source
  let sawName = false;
  // A page is painted in the order it is written, so what covers what is a
  // question of sequence. Text drawn after a box sits on top of it, which is
  // an ordinary dark banner with white lettering. Text drawn before a box is
  // underneath it, which is the thing worth reporting.
  let seq = 0;

  const num = (k) => (typeof args[args.length - k] === 'number' ? args[args.length - k] : 0);

  for (const t of tokens(content)) {
    if (t.type === 'number') { args.push(t.value); spans.push(t); continue; }
    if (t.type === 'name') { sawName = true; continue; }
    if (t.type !== 'op') { args = []; spans = []; sawName = false; continue; }

    switch (t.value) {
      case 'q': stack.push({ ctm, fillGray }); break;
      case 'Q': { const s = stack.pop(); if (s) { ctm = s.ctm; fillGray = s.fillGray; } break; }
      case 'cm': if (args.length >= 6) ctm = multiply(args.slice(-6), ctm); break;

      case 'g': case 'rg': case 'k': {
        const g = grayOf(t.value, args.slice(-({ g: 1, rg: 3, k: 4 })[t.value]));
        fillGray = g == null ? null : g;
        break;
      }
      case 'sc': case 'scn': fillGray = componentGray(args, sawName); break;
      // A new colour space resets the colour to its own initial value, which
      // is not knowable here without the space itself.
      case 'cs': fillGray = null; break;

      case 're':
        if (args.length >= 4) {
          // The whole instruction, operands included, so it can be removed
          // as a unit rather than leaving four stray numbers on the stack.
          pending.push({ rect: args.slice(-4), from: spans[spans.length - 4].start, to: t.end });
        }
        break;
      case 'f': case 'F': case 'f*': case 'b': case 'b*': case 'B': case 'B*': {
        for (const { rect: [x, y, w, h], from, to } of pending) {
          const [x0, y0] = apply(ctm, x, y);
          const [x1, y1] = apply(ctm, x + w, y + h);
          boxes.push({
            x: Math.min(x0, x1), y: Math.min(y0, y1),
            w: Math.abs(x1 - x0), h: Math.abs(y1 - y0),
            dark: fillGray != null && fillGray <= DARK,
            seq: seq++, from, to,
          });
        }
        pending = [];
        break;
      }
      case 'n': case 'S': case 's': pending = []; break;

      case 'BT': tm = IDENTITY; tlm = IDENTITY; break;
      case 'Tm': if (args.length >= 6) { tm = args.slice(-6); tlm = tm; } break;
      case 'Td': case 'TD': tlm = multiply([1, 0, 0, 1, num(2), num(1)], tlm); tm = tlm; break;
      case 'T*': tlm = multiply([1, 0, 0, 1, 0, -12], tlm); tm = tlm; break;
      case 'Tj': case 'TJ': case "'": case '"': {
        if (t.value === "'" || t.value === '"') { tlm = multiply([1, 0, 0, 1, 0, -12], tlm); tm = tlm; }
        const m = multiply(tm, ctm);
        texts.push({ x: m[4], y: m[5], seq: seq++ });
        break;
      }
      default: break;
    }
    args = [];
    spans = [];
    sawName = false;
  }
  return { boxes, texts };
}

// A run of text starts inside a dark box. The baseline sits at the bottom of
// the glyphs, so a little room is allowed below the box for a line whose
// baseline falls just outside it.
const SLACK = 2;

function coveredBy(box, t) {
  // Painted before the box, so the box is on top of it.
  if (t.seq > box.seq) return false;
  return t.x >= box.x - SLACK && t.x <= box.x + box.w + SLACK
    && t.y >= box.y - SLACK && t.y <= box.y + box.h + SLACK;
}

// A box has to be big enough to be hiding something. Rules and underlines are
// filled rectangles too, and a bullet is a small dark square.
const MIN_W = 12;
const MIN_H = 5;

function hiding(scan) {
  return scan.boxes.filter((b) => b.dark && b.w >= MIN_W && b.h >= MIN_H
    && scan.texts.some((t) => coveredBy(b, t)));
}

function inspect(contents) {
  let darkBoxes = 0;
  let covered = 0;
  let textRuns = 0;
  let pagesWithText = 0;

  for (const content of contents) {
    const { boxes, texts } = scanContent(content);
    textRuns += texts.length;
    if (texts.length) pagesWithText++;
    darkBoxes += boxes.filter((b) => b.dark && b.w >= MIN_W && b.h >= MIN_H).length;
    covered += hiding({ boxes, texts }).length;
  }
  return { darkBoxes, covered, textRuns, pagesWithText };
}

module.exports = { inspect, scanContent, hiding, tokens, MIN_W, MIN_H };
