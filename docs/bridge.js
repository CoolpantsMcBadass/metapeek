// Copied from web/bridge.js by tools/bundle.js. Edit that file, not this one.
'use strict';
// The web build's stand-in for preload.js.
//
// renderer/app.js talks to one object, window.metapeek, and knows nothing
// about how it is served. In the app that object forwards to the main
// process over IPC; here it answers from the page itself. Same shape, same
// method names, so app.js runs unmodified in both.
//
// The one thing app.js assumes that a browser cannot give it is a file path.
// Rather than teach it otherwise, every file dropped on the page is filed in
// a table under a made-up path, and lookups go through that table. app.js
// goes on believing it is passing paths around.
//
// Nothing here uploads anything. There is no fetch, no XMLHttpRequest and no
// form in the whole build; the file is read into memory by the page and
// parsed by the page. The tab works with the network disconnected, which is
// the easiest way to prove it.

(function () {
  const core = window.MetaPeekCore;

  const files = new Map();
  let nextId = 0;

  function register(file) {
    const id = ++nextId;
    // Shaped like a path so app.js's basename handling keeps working, and
    // named so that it is obviously not a real one if it ever surfaces.
    const virtualPath = `/opened/${id}/${file.name}`;
    files.set(virtualPath, file);
    return virtualPath;
  }

  async function bytesFor(virtualPath) {
    const file = files.get(virtualPath);
    if (!file) throw new Error('That file is no longer open. Drop it in again.');
    return core.Buffer.from(await file.arrayBuffer());
  }

  // A parse failure should read like the app's messages, not like a stack
  // trace. Anything genuinely unexpected still says what it was.
  function describe(err, name) {
    const m = String((err && err.message) || err);
    if (/not a zlib stream|invalid Huffman|deflate/i.test(m)) {
      return `${name} looks damaged: part of it could not be decompressed.`;
    }
    if (/no longer open/i.test(m)) return m;
    return `Could not read ${name}: ${m}`;
  }

  async function analyzeVirtual(virtualPath) {
    const file = files.get(virtualPath);
    const name = file ? file.name : virtualPath.split('/').pop();
    try {
      const buf = await bytesFor(virtualPath);
      const report = core.analyze(buf, {
        name,
        path: virtualPath,
        // A browser gives one date for a file and it is the modified time.
        // There is no created time to be had, and no way to know what kind
        // of machine it came off, so the source says so.
        fs: file && file.lastModified
          ? { mtime: new Date(file.lastModified), size: file.size, source: 'your computer' }
          : null,
      });
      return { ok: true, report };
    } catch (err) {
      return { ok: false, error: describe(err, name) };
    }
  }

  // Hand the browser a file to save. This is the only way out of the page,
  // and it goes to the machine the page is running on.
  function download(data, filename, type) {
    const blob = new Blob([data], { type: type || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoked on the next turn: revoking immediately can beat the download
    // in some browsers and produce an empty file.
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function chooseFiles(multiple) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = !!multiple;
      input.style.display = 'none';
      document.body.appendChild(input);
      // There is no cancel event that fires everywhere, so a page that never
      // gets a change event simply never resolves, which is what the app
      // does when the dialog is dismissed.
      input.addEventListener('change', () => {
        const picked = [...input.files].map(register);
        input.remove();
        resolve(picked);
      });
      input.click();
    });
  }

  // Reading a folder, without a filesystem.
  //
  // `webkitdirectory` on a file input is the whole of what a browser will
  // give: the user picks a folder and the page receives every file under it,
  // already walked, each carrying a `webkitRelativePath`. So the page never
  // descends anything; it filters a flat list instead, and lib/pick.js holds
  // the rules so that the same folder read here and read in the app comes
  // back with the same documents in it.
  //
  // Two of the app's three exclusions have no meaning here and are simply
  // absent: iCloud eviction is a filesystem state a browser cannot see, and
  // there is nothing to say about folders that could not be opened, because
  // the browser opened all of them before handing the list over.
  const MAX_FOLDER_FILES = 400;

  // Set by pickFolder, read once by analyzeFolder.
  let pendingFolder = null;

  function chooseFolder() {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.webkitdirectory = true;
      input.multiple = true;
      input.style.display = 'none';
      document.body.appendChild(input);
      input.addEventListener('change', () => {
        const picked = [...input.files];
        input.remove();
        resolve(picked);
      });
      input.click();
    });
  }

  // The folder's own name, which is the first segment of every relative path
  // the browser hands over.
  function folderNameOf(files) {
    const first = files[0] && files[0].webkitRelativePath;
    return (first && first.split('/')[0]) || 'folder';
  }

  async function analyzeFolderFiles(chosen) {
    if (!chosen.length) return { ok: false, error: 'That folder is empty.' };
    const folder = folderNameOf(chosen);

    const lockFiles = [];
    const wanted = [];
    for (const file of chosen) {
      const rel = file.webkitRelativePath || file.name;
      if (core.pick.skipRelative(rel)) continue;
      if (core.lockfile.isLockName(file.name)) {
        lockFiles.push(file);
        continue;
      }
      if (core.pick.wantFile(file.name, core.READABLE_EXT)) wanted.push(file);
    }
    if (!wanted.length) {
      return { ok: false, error: `Nothing readable in ${folder}. Documents in formats MetaPeek knows are what it looks for.` };
    }

    // Sorted so reading the same folder twice reads the same way twice, the
    // way the app's walk is. A browser's file order is not guaranteed.
    wanted.sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name));
    const capped = wanted.slice(0, MAX_FOLDER_FILES);

    // A lock file is not a document. It is a file whose whole content is the
    // name of whoever had the document open, and that name is worth having.
    const named = [];
    for (const file of lockFiles) {
      try {
        const owner = core.lockfile.ownerName(core.Buffer.from(await file.arrayBuffer()));
        if (owner) named.push({ name: file.name, owner, of: core.lockfile.documentSuffix(file.name) });
      } catch { /* a lock file we cannot read says nothing */ }
    }

    const reports = [];
    const rows = [];
    for (const file of capped) {
      // Registered as it is read, so clicking a row can open that document's
      // own report through the same path table every other file goes through.
      const virtualPath = register(file);
      const res = await analyzeVirtual(virtualPath);
      if (res.ok) {
        reports.push(res.report);
        rows.push(core.folderRow(res.report));
      } else {
        rows.push({ name: file.name, path: virtualPath, error: res.error });
      }
    }

    return {
      ok: true,
      folder,
      rows,
      across: core.aggregate(reports, { lockFiles: named }),
      skipped: { overCap: wanted.length - capped.length, evicted: 0, unreadable: 0 },
    };
  }

  const noop = () => {};

  window.metapeek = {
    // Every File the page sees gets filed here, so app.js can go on treating
    // drag-and-drop and the file picker as things that produce paths.
    pathForFile: (file) => register(file),

    analyzePath: (p) => analyzeVirtual(p),

    analyzeBuffer: async (name, bytes) => {
      try {
        return { ok: true, report: core.analyze(core.Buffer.from(bytes), { name }) };
      } catch (err) {
        return { ok: false, error: describe(err, name) };
      }
    },

    pickFiles: (multiple) => chooseFiles(multiple),

    // app.js picks a folder and then asks for it by path, because that is
    // what the app does. A browser never gives a path, so the chosen files
    // wait here between the two calls under a token shaped like one, the
    // same trick every single file already goes through.
    pickFolder: async () => {
      const chosen = await chooseFolder();
      if (!chosen.length) return null;
      pendingFolder = chosen;
      return `/opened/folder/${folderNameOf(chosen)}`;
    },

    analyzeFolder: async (token) => {
      const chosen = pendingFolder;
      pendingFolder = null;
      if (!chosen) return { ok: false, error: 'That folder is no longer open. Choose it again.' };
      const res = await analyzeFolderFiles(chosen);
      if (res.ok) res.folder = token;
      return res;
    },

    // The depth is chosen in the page, the same question the app asks. An
    // unrecognised one is refused here rather than falling through to the
    // destructive default.
    scrubFile: async (virtualPath, level) => {
      try {
        if (level != null && level !== 'identity' && level !== 'history') {
          return { ok: false, error: `"${level}" is not a cleaning depth. Choose identity or history.` };
        }
        const buf = await bytesFor(virtualPath);
        const result = core.scrub(buf, { level: level || 'history' });
        if (!result.ok) return { ok: false, error: result.reason };
        const name = core.scrubbedName(virtualPath.split('/').pop());
        download(result.data, name);
        return { ok: true, savedTo: name, changes: result.changes };
      } catch (err) {
        return { ok: false, error: describe(err, virtualPath.split('/').pop()) };
      }
    },

    saveText: async (text, defaultName) => {
      download(text, defaultName, 'text/plain;charset=utf-8');
      return { ok: true, savedTo: defaultName };
    },

    // Nothing to reveal: the page has no idea where the file lives, and
    // the button that would call this is not on the web toolbar.
    reveal: noop,

    // The browser draws the window. These exist because app.js calls them.
    windowCmd: noop,
    isMaximized: async () => false,
    onWindowState: noop,

    // No native menu bar on a web page; the toolbar carries every action.
    // Keyboard shortcuts are wired below instead.
    onMenu: (fn) => { window.metapeek._menu = fn; },
    // No native menu bar on the page, so nothing switches the reading order
    // there yet and app.js keeps its default.
    onLens: noop,
    onOpenPath: noop,
    onOpenPair: noop,
    onStatus: noop,
  };

  // The app gets these from the File menu. On the page they are the only way
  // to reach save-as-JSON at all, so they are not a nicety.
  window.addEventListener('keydown', (e) => {
    const accel = e.metaKey || e.ctrlKey;
    if (!accel || !window.metapeek._menu) return;
    const k = e.key.toLowerCase();
    let action = null;
    if (k === 'o') action = e.shiftKey ? 'compare' : 'open';
    else if (k === 'f' && e.shiftKey) action = 'open-folder';
    else if (k === 's') action = e.shiftKey ? 'save-json' : 'save-markdown';
    else if (k === 'c' && e.shiftKey) action = 'copy-markdown';
    if (action) {
      e.preventDefault();
      window.metapeek._menu(action);
    }
  });
})();
