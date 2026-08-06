'use strict';
// Word, Excel and PowerPoint write a companion file beside a document while
// it is open, named "~$" followed by the document's name with its first two
// characters removed. Its whole content is the name of whoever has the file
// open, which is how a second person gets told the document is locked for
// editing by somebody.
//
// It is deleted on a clean close and survives a crash, a force quit or a
// dropped connection, so they accumulate. They matter here because a lock
// file is not a document with metadata inside it: it is a file that is
// nothing but a person's name, and it can name somebody other than the
// person sending the folder on.
//
// Layout, from a real one: a length byte, the name in the local single-byte
// encoding, padding, then the same length as a 16-bit value and the name
// again in UTF-16LE. The wide copy is the one read here, because it is the
// one that survives a name the single-byte encoding cannot spell.

const isLockName = (name) => /^~\$/.test(name);

// The document this was written for. Office drops the first two characters
// of the name to make room for the marker, so what is left is a suffix, not
// a filename: "~$deo 2 transcript.docx" belonged to "video 2 transcript.docx".
function documentSuffix(name) {
  return isLockName(name) ? name.slice(2) : null;
}

function ownerName(buf) {
  if (!buf || buf.length < 8) return null;

  // The wide copy sits after the single-byte one. Its own length prefix is a
  // 16-bit little-endian count of characters, and it has to agree with the
  // byte at the start for this to be the shape we think it is.
  const declared = buf[0];
  if (declared === 0 || declared > 52) return null;

  for (let i = 1; i + 2 + declared * 2 <= buf.length; i++) {
    if (buf.readUInt16LE(i) !== declared) continue;
    const wide = buf.subarray(i + 2, i + 2 + declared * 2);
    const name = wide.toString('ucs2');
    if (plausible(name)) return name;
  }

  // Fall back to the single-byte copy for a file that does not carry the
  // wide one where expected.
  const narrow = buf.subarray(1, 1 + declared).toString('latin1');
  return plausible(narrow) ? narrow : null;
}

// A name, not a run of padding that happened to line up. Names have spaces
// in them, so it is the control characters that rule a candidate out.
function plausible(s) {
  if (!s || s.length < 2 || s.length > 52) return false;
  if (/[\x00-\x1f]/.test(s)) return false;
  return /[A-Za-z]{2}/.test(s);
}

module.exports = { isLockName, documentSuffix, ownerName };
