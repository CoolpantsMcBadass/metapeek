'use strict';
// Just enough XML for Office/OpenDocument metadata parts. These are small,
// machine-written, and never contain CDATA or DTDs, so a scanner beats a
// full parser here and keeps the app dependency-free.

// Turn &amp; &#39; and &#x2019; into the characters they stand for. Anything
// that is not one of those is left exactly as written.
function decodeEntities(s) {
  if (!s || s.indexOf('&') === -1) return s;
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, ent) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      // fromCodePoint throws on anything past the last Unicode code point,
      // and hands back an unpaired half for a surrogate. A document with a
      // malformed entity in it is still a document worth reading, so a number
      // that names no character is left on the page as it was written.
      const real = Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        && !(code >= 0xd800 && code <= 0xdfff);
      return real ? String.fromCodePoint(code) : m;
    }
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    return ent in named ? named[ent] : m;
  });
}

function escapeXml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

// Text content of the first <tag>…</tag>. Tag name is matched with or without
// its namespace prefix so callers can ask for "creator" or "dc:creator".
function text(xml, tag) {
  if (!xml) return null;
  const local = tag.includes(':') ? tag.split(':').pop() : tag;
  const re = new RegExp(`<(?:[\\w.-]+:)?${local}(\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${local}>`, 'i');
  const m = re.exec(xml);
  if (!m) return null;
  const v = decodeEntities(m[2]).trim();
  return v === '' ? null : v;
}

// Self-closing or empty elements often hold their value in an attribute.
function attrOf(xml, tag, attr) {
  if (!xml) return null;
  const local = tag.includes(':') ? tag.split(':').pop() : tag;
  const re = new RegExp(`<(?:[\\w.-]+:)?${local}(\\s[^>]*?)/?>`, 'i');
  const m = re.exec(xml);
  return m ? attr1(m[1] || '', attr) : null;
}

function attr1(attrString, attr) {
  const local = attr.includes(':') ? attr.split(':').pop() : attr;
  const re = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${local}\\s*=\\s*"([^"]*)"`, 'i');
  const m = re.exec(attrString);
  return m ? decodeEntities(m[1]) : null;
}

// Every occurrence of an attribute on a given tag, in document order.
function allAttrs(xml, tag, attr) {
  if (!xml) return [];
  const local = tag.includes(':') ? tag.split(':').pop() : tag;
  const re = new RegExp(`<(?:[\\w.-]+:)?${local}(\\s[^>]*?)/?>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(xml))) {
    const v = attr1(m[1] || '', attr);
    if (v != null) out.push(v);
  }
  return out;
}

// All open tags of a name with their attributes parsed into an object.
function elements(xml, tag) {
  if (!xml) return [];
  const local = tag.includes(':') ? tag.split(':').pop() : tag;
  const re = new RegExp(`<(?:[\\w.-]+:)?${local}(\\s[^>]*?)?/?>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(xml))) {
    const attrs = {};
    const s = m[1] || '';
    const are = /(?:([\w.-]+):)?([\w.-]+)\s*=\s*"([^"]*)"/g;
    let a;
    while ((a = are.exec(s))) attrs[a[2]] = decodeEntities(a[3]);
    out.push({ attrs, index: m.index });
  }
  return out;
}

function count(xml, tag) {
  if (!xml) return 0;
  const local = tag.includes(':') ? tag.split(':').pop() : tag;
  const re = new RegExp(`<(?:[\\w.-]+:)?${local}[\\s/>]`, 'gi');
  return (xml.match(re) || []).length;
}

// All text nodes concatenated, for "is there any readable text" checks.
function stripTags(xml) {
  return decodeEntities(String(xml).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

module.exports = { text, attrOf, attr1, allAttrs, elements, count, stripTags, decodeEntities, escapeXml };
