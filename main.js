'use strict';
// Electron main process. All file reading and parsing happens here; the
// window only ever receives a finished report. Nothing leaves the machine:
// there is no network code in this app at all.
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme } = require('electron');
const fs = require('fs/promises');
const path = require('path');
const { analyze } = require('./lib/analyze');
const { scrub, scrubbedName } = require('./lib/scrub');
const { uncover, uncoveredName } = require('./lib/uncover');
const { readResilient, describeReadError } = require('./lib/readfile');
const { collectFiles, BUNDLE_EXT } = require('./lib/collect');
const { aggregate, folderRow } = require('./lib/aggregate');

// Several parsers read the whole file into one latin1 string, and V8 refuses
// to build a string longer than 2**29-24 bytes. The ceiling has to sit under
// that rather than on the round number just above it: a file in the sliver
// between the two got past this check and then failed with V8's own message,
// "Cannot create a string longer than 0x1fffffe8 characters", instead of the
// one written for the person holding the file.
const MAX_BYTES = 500 * 1024 * 1024;
const DEV_ICON = path.join(__dirname, 'build', 'icon.png');
let win = null;

// --- appearance ---
//
// Chromium answers prefers-color-scheme from nativeTheme, so setting the
// theme source is all it takes: the stylesheet needs no knowledge of this.
// The default is light rather than system, because that is what was asked
// for; "System" is one menu item away.
const THEMES = ['light', 'dark', 'system'];

// What the panel is being read for. The two orders answer different
// questions with the same analysis: "what does this file give away about me",
// which is what the app was built for, and "how did this document come to
// exist", which is what somebody marking a set of coursework is asking.
// Nothing is hidden by either one. Only the order changes, because on a
// narrow panel order is what says which finding matters.
const LENSES = ['privacy', 'coursework'];
let settings = { theme: 'light', lens: 'privacy' };

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

async function loadSettings() {
  try {
    const raw = JSON.parse(await fs.readFile(settingsPath(), 'utf8'));
    if (THEMES.includes(raw.theme)) settings.theme = raw.theme;
    if (LENSES.includes(raw.lens)) settings.lens = raw.lens;
  } catch {
    // No settings yet, or unreadable. The defaults stand.
  }
  nativeTheme.themeSource = settings.theme;
}

async function setTheme(theme) {
  if (!THEMES.includes(theme)) return;
  settings.theme = theme;
  nativeTheme.themeSource = theme;
  buildMenu();
  try {
    await fs.writeFile(settingsPath(), JSON.stringify(settings, null, 2), 'utf8');
  } catch (err) {
    // A preference that cannot be saved still applies for this session.
    console.error('[settings] could not be saved:', err.message);
  }
}

async function setLens(lens) {
  if (!LENSES.includes(lens)) return;
  settings.lens = lens;
  buildMenu();
  if (win && !win.isDestroyed()) win.webContents.send('lens', lens);
  try {
    await fs.writeFile(settingsPath(), JSON.stringify(settings, null, 2), 'utf8');
  } catch (err) {
    console.error('[settings] could not be saved:', err.message);
  }
}

// Files that arrived before the page could listen for them. A cold "Open
// With" hands macOS the file before the window exists, and the renderer only
// has its listener once the page has loaded, so this has to be a queue and not
// a timer — a timer races the load and drops the file without saying so.
let pending = [];
let rendererReady = false;

function offerPaths(paths) {
  if (!paths.length) return;
  pending.push(...paths);
  // macOS sends one open-file event per file in a multiple selection, back to
  // back. Flushing on the next tick lets a pair arrive together and open as a
  // comparison, rather than the second quietly replacing the first.
  setImmediate(flushPending);
}

function flushPending() {
  if (!rendererReady || !win || win.isDestroyed() || !pending.length) return;
  const paths = pending;
  pending = [];
  if (paths.length > 1) win.webContents.send('open-pair', paths.slice(0, 2));
  else win.webContents.send('open-path', paths[0]);
}

function createWindow() {
  // A palette, not a document window: narrow enough to sit beside the file
  // it is describing, tall enough to read a finding without scrolling.
  win = new BrowserWindow({
    width: 420,
    height: 680,
    minWidth: 360,
    minHeight: 420,
    // The whole frame is drawn by the page: the title bar, its controls and
    // the outer rounded edge are part of the design rather than the system's.
    // That means the three window buttons are ours to wire up, below.
    frame: false,
    // The page draws a rounded panel with its own offset shadow, so the strip
    // outside it has to be genuinely transparent: anything opaque there reads
    // as a pale border around the window's black outline.
    transparent: true,
    backgroundColor: '#00000000',
    // Only when running from source. A packaged app carries its icon in the
    // bundle, and build/ is the packager's resource folder rather than
    // something that ships inside it.
    ...(app.isPackaged ? {} : { icon: DEV_ICON }),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  rendererReady = false;
  win.webContents.on('did-finish-load', () => {
    rendererReady = true;
    // The page starts on the default order and is told the saved one here,
    // rather than asking for it: a reload must not leave the panel ordered
    // one way while the menu is ticked the other.
    win.webContents.send('lens', settings.lens);
    flushPending();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // A file named on the command line opens straight away.
  offerPaths(filesFromArgv(process.argv));

  // Surface renderer errors in the terminal during development. Electron 35
  // collapsed this event's arguments into one object and made `level` a name
  // rather than a number, so the old `level >= 2` test silently passed for
  // every message — including the ones that are not problems.
  win.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
    if (level === 'error' || level === 'warning') {
      console.error(`[renderer] ${message} (${sourceId}:${lineNumber})`);
    }
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[renderer gone]', details.reason);
  });

  // The page draws the maximise button, so it has to be told when the window
  // changes state by any other route: a double-clicked title bar, the green
  // zoom gesture, or the Window menu.
  const sendState = () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('window-state', { maximized: win.isMaximized() || win.isFullScreen() });
    }
  };
  for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    win.on(ev, sendState);
  }

  // Nothing in this app should ever open a browser or navigate away.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

app.whenReady().then(async () => {
  // A packaged app takes its Dock icon from the bundle. Running from source
  // there is no bundle, so the Dock shows Electron's own icon unless we say
  // otherwise — worth doing, because that is how this app is usually run.
  if (process.platform === 'darwin' && !app.isPackaged) {
    // app.dock is undefined when there is no Dock to talk to.
    try { app.dock?.setIcon(DEV_ICON); }
    catch { /* Cosmetic. Never worth failing the launch over. */ }
  }
  await loadSettings();
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Files dropped on the dock icon, or opened with "Open With". On a cold start
// this fires before the app is ready, so the path waits in the queue until
// there is a window with a page in it to receive it.
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (app.isReady() && (!win || win.isDestroyed())) createWindow();
  offerPaths([filePath]);
});

// Electron passes its own switches through argv, so only keep arguments
// that actually name a readable file.
function filesFromArgv(argv) {
  return argv
    .slice(1)
    .filter((a) => !a.startsWith('-'))
    .filter((a) => {
      try {
        // A folder named on the command line opens as a folder, so it has
        // to survive this filter: the extension test is there to drop
        // Electron's own switches, not to refuse a directory.
        const st = require('fs').statSync(a);
        return st.isDirectory() || (st.isFile() && path.extname(a) !== '');
      } catch {
        return false;
      }
    })
    .filter((a) => path.resolve(a) !== path.resolve(__dirname));
}

function buildMenu() {
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Open…',
          accelerator: 'CmdOrCtrl+O',
          click: () => win && win.webContents.send('menu', 'open'),
        },
        {
          label: 'Open Folder…',
          accelerator: 'CmdOrCtrl+Shift+F',
          click: () => win && win.webContents.send('menu', 'open-folder'),
        },
        {
          label: 'Compare Two Files…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => win && win.webContents.send('menu', 'compare'),
        },
        { type: 'separator' },
        {
          label: 'Copy Report as Markdown',
          accelerator: 'CmdOrCtrl+Shift+C',
          click: () => win && win.webContents.send('menu', 'copy-markdown'),
        },
        {
          label: 'Save Report as Markdown…',
          accelerator: 'CmdOrCtrl+S',
          click: () => win && win.webContents.send('menu', 'save-markdown'),
        },
        {
          label: 'Save Report as JSON…',
          click: () => win && win.webContents.send('menu', 'save-json'),
        },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        {
          label: 'Appearance',
          submenu: [
            {
              label: 'Light',
              type: 'radio',
              checked: settings.theme === 'light',
              click: () => setTheme('light'),
            },
            {
              label: 'Dark',
              type: 'radio',
              checked: settings.theme === 'dark',
              click: () => setTheme('dark'),
            },
            {
              label: 'Match System',
              type: 'radio',
              checked: settings.theme === 'system',
              click: () => setTheme('system'),
            },
          ],
        },
        {
          label: 'Reading For',
          submenu: [
            {
              label: 'Privacy',
              type: 'radio',
              checked: settings.lens === 'privacy',
              click: () => setLens('privacy'),
            },
            {
              label: 'How It Was Written',
              type: 'radio',
              checked: settings.lens === 'coursework',
              click: () => setLens('coursework'),
            },
          ],
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Progress goes to the window so a slow iCloud fetch does not look frozen.
const sendStatus = (text) => win && !win.isDestroyed() && win.webContents.send('status', text);

async function readAndAnalyze(filePath) {
  const buf = await readResilient(filePath, { onStatus: sendStatus, maxBytes: MAX_BYTES });
  const stat = await fs.stat(filePath);
  return analyze(buf, {
    name: path.basename(filePath),
    path: filePath,
    fs: { birthtime: stat.birthtime, mtime: stat.mtime, size: stat.size },
  });
}

// The frame is drawn by the page, so these three do what the system's own
// buttons used to. Anything unrecognised is ignored rather than trusted.
ipcMain.on('window-cmd', (e, action) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w || w.isDestroyed()) return;
  if (action === 'minimize') w.minimize();
  else if (action === 'maximize') (w.isMaximized() ? w.unmaximize() : w.maximize());
  else if (action === 'close') w.close();
});

ipcMain.handle('window-is-maximized', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  return !!w && !w.isDestroyed() && (w.isMaximized() || w.isFullScreen());
});

ipcMain.handle('analyze-path', async (_e, filePath) => {
  try {
    // A folder arriving here is not a mistake, it is the other kind of read.
    // Every route into the app goes through this one call: the file dialog, a
    // drag onto the window, "Open With", a path on the command line. Noticing
    // a directory here is what makes all four of them open a folder, instead
    // of only the button that was built for it.
    //
    // A Keynote, Pages or Numbers document saved as a bundle is a directory
    // too, and it is a document. Those keep the failure they already had,
    // which at least says something about the document.
    const stat = await fs.stat(filePath);
    const ext = path.extname(filePath).slice(1).toLowerCase();
    if (stat.isDirectory() && !BUNDLE_EXT.has(ext)) return { ok: true, folder: filePath };
    return { ok: true, report: await readAndAnalyze(filePath) };
  } catch (err) {
    return { ok: false, error: describeReadError(err, filePath) };
  }
});

// Used when the renderer has the bytes but no path (rare, but drag-and-drop
// from some sources gives no filesystem path).
ipcMain.handle('analyze-buffer', async (_e, { name, bytes }) => {
  try {
    return { ok: true, report: analyze(Buffer.from(bytes), { name }) };
  } catch (err) {
    return { ok: false, error: describeReadError(err, name) };
  }
});

ipcMain.handle('pick-files', async (_e, multiple) => {
  const res = await dialog.showOpenDialog(win, {
    title: multiple ? 'Choose two files to compare' : 'Choose a file to inspect',
    properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
  });
  return res.canceled ? [] : res.filePaths;
});

ipcMain.handle('pick-folder', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose a folder to read',
    properties: ['openDirectory'],
  });
  return res.canceled ? null : res.filePaths[0] || null;
});

// A folder is read for what no single file in it can say, so the whole set
// has to be parsed before anything is worth showing. That is the one place
// this app can be asked to do unbounded work, and a teaching folder shared
// over a network drive is exactly where somebody would find the ceiling. The
// cap is stated in the result rather than applied quietly.
const MAX_FOLDER_FILES = 400;

ipcMain.handle('analyze-folder', async (_e, folderPath) => {
  try {
    const { files, lockFiles, evicted, missing } = collectFiles([folderPath]);
    if (!files.length) {
      return { ok: false, error: `Nothing readable in ${path.basename(folderPath)}. Documents in formats metapeek knows are what it looks for.` };
    }
    const capped = files.slice(0, MAX_FOLDER_FILES);
    const reports = [];
    const rows = [];

    for (let i = 0; i < capped.length; i++) {
      sendStatus(`Reading ${i + 1} of ${capped.length}…`);
      try {
        const report = await readAndAnalyze(capped[i]);
        reports.push(report);
        rows.push(folderRow(report));
      } catch (err) {
        // One unreadable file must not end the run. It keeps its row, saying
        // what went wrong, so a folder of thirty does not silently become a
        // folder of twenty-nine.
        rows.push({
          name: path.basename(capped[i]),
          path: capped[i],
          error: describeReadError(err, capped[i]),
        });
      }
    }
    sendStatus('');

    return {
      ok: true,
      folder: folderPath,
      rows,
      across: aggregate(reports, { lockFiles }),
      skipped: {
        overCap: files.length - capped.length,
        evicted: evicted.length,
        unreadable: missing.length,
      },
    };
  } catch (err) {
    return { ok: false, error: describeReadError(err, folderPath) };
  }
});

// The depth comes from the renderer, which asks before the save sheet opens.
// Anything that is not one of the two is refused rather than guessed at: a
// typo must not quietly become the destructive one.
const SCRUB_LEVELS = new Set(['identity', 'history']);

ipcMain.handle('scrub-file', async (_e, { path: filePath, level }) => {
  try {
    if (level != null && !SCRUB_LEVELS.has(level)) {
      return { ok: false, error: `"${level}" is not a cleaning depth. Choose identity or history.` };
    }
    const buf = await readResilient(filePath, { onStatus: sendStatus, maxBytes: MAX_BYTES });
    const result = scrub(buf, { level: level || 'history' });
    if (!result.ok) return { ok: false, error: result.reason };

    const suggested = path.join(path.dirname(filePath), scrubbedName(path.basename(filePath)));
    const save = await dialog.showSaveDialog(win, {
      title: 'Save the cleaned copy',
      defaultPath: suggested,
      message: 'Your original file is not changed.',
    });
    if (save.canceled) return { ok: false, cancelled: true };

    // Refuse to overwrite the file we just read, whatever the dialog returned.
    if (path.resolve(save.filePath) === path.resolve(filePath)) {
      return { ok: false, error: 'MetaPeek will not overwrite the original. Choose a different name.' };
    }
    await fs.writeFile(save.filePath, result.data);
    return { ok: true, savedTo: save.filePath, changes: result.changes };
  } catch (err) {
    return { ok: false, error: describeReadError(err, filePath) };
  }
});

// A copy with the covering boxes taken off, for a PDF whose redaction never
// removed the text. It shows nothing a reader could not already select; what
// it does is make the failure visible, which is what it takes to report one.
ipcMain.handle('uncover-file', async (_e, filePath) => {
  try {
    const buf = await readResilient(filePath, { onStatus: sendStatus, maxBytes: MAX_BYTES });
    const result = uncover(buf);
    if (!result.ok) return { ok: false, error: result.reason };

    const save = await dialog.showSaveDialog(win, {
      title: 'Save a copy with the boxes taken off',
      defaultPath: path.join(path.dirname(filePath), uncoveredName(path.basename(filePath))),
      message: 'Your original file is not changed.',
    });
    if (save.canceled) return { ok: false, cancelled: true };
    if (path.resolve(save.filePath) === path.resolve(filePath)) {
      return { ok: false, error: 'MetaPeek will not overwrite the original. Choose a different name.' };
    }
    await fs.writeFile(save.filePath, result.data);
    return { ok: true, savedTo: save.filePath, removed: result.removed };
  } catch (err) {
    return { ok: false, error: describeReadError(err, filePath) };
  }
});

ipcMain.handle('reveal', async (_e, filePath) => {
  shell.showItemInFolder(filePath);
});

ipcMain.handle('save-text', async (_e, { text, defaultName }) => {
  const save = await dialog.showSaveDialog(win, { title: 'Save report', defaultPath: defaultName });
  if (save.canceled) return { ok: false, cancelled: true };
  await fs.writeFile(save.filePath, text, 'utf8');
  return { ok: true, savedTo: save.filePath };
});
