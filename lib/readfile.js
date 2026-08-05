'use strict';
// Reading a file is not always instant. Under iCloud Drive's "Optimize Mac
// Storage", files you have not opened in a while are evicted: the name stays
// on disk but the contents live only in iCloud. Opening one triggers a
// transparent download, and when that download stalls the read fails with
// ETIMEDOUT. The same applies to any network volume.
//
// Kept free of Electron so it can be tested on its own.
const fs = require('fs/promises');
const path = require('path');
const { execFile } = require('child_process');

// Failures that are worth another attempt: the file is fine, the transport
// is not. Anything else (ENOENT, EACCES) will fail identically on a retry.
const RETRYABLE = new Set([
  'ETIMEDOUT', 'ETIME', 'EAGAIN', 'EBUSY', 'EINTR',
  'ENOTCONN', 'EHOSTDOWN', 'EHOSTUNREACH', 'ENETDOWN', 'ENETUNREACH', 'ECONNRESET',
]);

// A dataless file reports its real size but occupies no blocks: the metadata
// is local, the contents are not.
function isEvicted(stat) {
  return !!stat && stat.size > 0 && stat.blocks === 0;
}

// The older placeholder style, where the visible name is replaced by a
// hidden stub: "report.docx" becomes ".report.docx.icloud".
function placeholderFor(filePath) {
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.icloud`);
}

async function hasPlaceholder(filePath) {
  try {
    await fs.stat(placeholderFor(filePath));
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ask the file provider to fetch the contents now. Harmless on files that
// are not in iCloud, so it never needs to be conditional.
function requestDownload(filePath) {
  return new Promise((resolve) => {
    try {
      const child = execFile('/usr/bin/brctl', ['download', filePath], { timeout: 30000 }, () => resolve());
      child.on('error', () => resolve());
    } catch {
      resolve();
    }
  });
}

// Poll until the contents are actually local, or give up.
async function waitForContents(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await fs.stat(filePath);
      if (!isEvicted(st)) return true;
    } catch {
      return false;
    }
    await sleep(600);
  }
  return false;
}

/**
 * Read a file, coping with contents that have to be fetched first.
 * onStatus is called with a short line to show the person waiting.
 */
async function readResilient(filePath, { onStatus = () => {}, attempts = 3, maxBytes = Infinity } = {}) {
  let stat = null;
  try {
    stat = await fs.stat(filePath);
  } catch (err) {
    // The visible name may be gone while a placeholder stub remains.
    if (err.code === 'ENOENT' && await hasPlaceholder(filePath)) {
      const e = new Error('evicted');
      e.code = 'EVICTED';
      throw e;
    }
    throw err;
  }

  if (stat.isDirectory()) {
    const e = new Error('That is a folder, not a file.');
    e.code = 'EISDIR';
    throw e;
  }
  if (stat.size > maxBytes) {
    // The ceiling is a few hundred megabytes, so most files that hit this are
    // measured in MB and "0.5 GB" reads as a rounding error rather than a size.
    const size = stat.size >= 1e9
      ? `${(stat.size / 1e9).toFixed(1)} GB`
      : `${Math.round(stat.size / 1e6)} MB`;
    const e = new Error(`That file is ${size}, which is larger than MetaPeek will open.`);
    e.code = 'TOOBIG';
    throw e;
  }

  // Fetch before reading when we can see the contents are not here yet,
  // rather than waiting for the read to time out.
  if (isEvicted(stat)) {
    onStatus('Downloading from iCloud. This file is not stored on this Mac.');
    await requestDownload(filePath);
    await waitForContents(filePath, 60000);
  }

  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fs.readFile(filePath);
    } catch (err) {
      lastError = err;
      if (!RETRYABLE.has(err.code) || attempt === attempts) break;
      onStatus(attempt === 1
        ? 'Still fetching this file from iCloud. Trying again.'
        : `Fetching from iCloud, attempt ${attempt + 1} of ${attempts}.`);
      await requestDownload(filePath);
      await waitForContents(filePath, 30000);
      await sleep(400 * attempt);
    }
  }
  throw lastError;
}

// Turn an errno into something worth reading.
function describeReadError(err, name) {
  const base = path.basename(name || 'that file');
  switch (err && err.code) {
    case 'ETIMEDOUT':
    case 'ETIME':
    case 'ENOTCONN':
    case 'EHOSTDOWN':
    case 'EHOSTUNREACH':
    case 'ENETDOWN':
    case 'ENETUNREACH':
      return `${base} is stored in iCloud rather than on this Mac, and downloading it timed out. Open it once in Finder to pull it down, or turn off System Settings > General > Storage > Optimize Mac Storage, then try again.`;
    case 'EVICTED':
      return `${base} has been moved out of local storage by iCloud, so there is nothing here to read yet. Open it once in Finder to download it, then try again.`;
    case 'ENOENT':
      return `${base} could not be found. It may have been moved or renamed.`;
    case 'EACCES':
    case 'EPERM':
      return `macOS would not let MetaPeek read ${base}. Check the file's permissions, or move it out of a protected folder.`;
    case 'EISDIR':
      return 'That is a folder. Drop a single file instead.';
    case 'TOOBIG':
      return err.message;
    default:
      return (err && err.message) || `Something went wrong reading ${base}.`;
  }
}

module.exports = { readResilient, describeReadError, isEvicted, RETRYABLE, placeholderFor };
