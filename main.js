'use strict';
// Electron main process. All file reading and parsing happens here; the
// window only ever receives a finished report. Nothing leaves the machine:
// there is no network code in this app at all.
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme } = require('electron');
const fs = require('fs/promises');
const path = require('path');
const { analyze } = require('./lib/analyze');
const { scrub, scrubbedName } = require('./lib/scrub');
const { readResilient, describeReadError } = require('./lib/readfile');

const MAX_BYTES = 512 * 1024 * 1024;
let win = null;

// --- appearance ---
//
// Chromium answers prefers-color-scheme from nativeTheme, so setting the
// theme source is all it takes: the stylesheet needs no knowledge of this.
// The default is light rather than system, because that is what was asked
// for; "System" is one menu item away.
const THEMES = ['light', 'dark', 'system'];
let settings = { theme: 'light' };

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

async function loadSettings() {
  try {
    const raw = JSON.parse(await fs.readFile(settingsPath(), 'utf8'));
    if (THEMES.includes(raw.theme)) settings.theme = raw.theme;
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

function createWindow() {
  // A palette, not a document window: narrow enough to sit beside the file
  // it is describing, tall enough to read a finding without scrolling.
  win = new BrowserWindow({
    width: 420,
    height: 680,
    minWidth: 360,
    minHeight: 420,
    titleBarStyle: 'hiddenInset',
    // Matches the title bar in the stylesheet, so the window does not flash
    // the wrong colour before the page paints.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1d1e' : '#e6e7e1',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // A file named on the command line opens straight away.
  const queued = filesFromArgv(process.argv);
  if (queued.length) {
    win.webContents.once('did-finish-load', () => {
      win.webContents.send(queued.length > 1 ? 'open-pair' : 'open-path', queued.length > 1 ? queued.slice(0, 2) : queued[0]);
    });
  }

  // Surface renderer errors in the terminal during development.
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) console.error(`[renderer] ${message} (${sourceId}:${line})`);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[renderer gone]', details.reason);
  });

  // Nothing in this app should ever open a browser or navigate away.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

app.whenReady().then(async () => {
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

// Files dropped on the dock icon, or opened with "Open With".
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  const send = () => win && win.webContents.send('open-path', filePath);
  if (win) send(); else app.whenReady().then(() => setTimeout(send, 400));
});

// Electron passes its own switches through argv, so only keep arguments
// that actually name a readable file.
function filesFromArgv(argv) {
  return argv
    .slice(1)
    .filter((a) => !a.startsWith('-'))
    .filter((a) => {
      try {
        return require('fs').statSync(a).isFile() && path.extname(a) !== '';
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

ipcMain.handle('analyze-path', async (_e, filePath) => {
  try {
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

ipcMain.handle('scrub-file', async (_e, filePath) => {
  try {
    const buf = await readResilient(filePath, { onStatus: sendStatus, maxBytes: MAX_BYTES });
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const result = scrub(buf, ext);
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

ipcMain.handle('reveal', async (_e, filePath) => {
  shell.showItemInFolder(filePath);
});

ipcMain.handle('save-text', async (_e, { text, defaultName }) => {
  const save = await dialog.showSaveDialog(win, { title: 'Save report', defaultPath: defaultName });
  if (save.canceled) return { ok: false, cancelled: true };
  await fs.writeFile(save.filePath, text, 'utf8');
  return { ok: true, savedTo: save.filePath };
});
