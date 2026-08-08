'use strict';
// The only bridge between the page and the system. Everything is a named
// call; the renderer never gets fs, Node, or a way to reach the network.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('metapeek', {
  // Electron 32+ removed File.path; this is the supported replacement.
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch {
      return null;
    }
  },
  analyzePath: (p) => ipcRenderer.invoke('analyze-path', p),
  analyzeBuffer: (name, bytes) => ipcRenderer.invoke('analyze-buffer', { name, bytes }),
  pickFiles: (multiple) => ipcRenderer.invoke('pick-files', !!multiple),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  analyzeFolder: (p) => ipcRenderer.invoke('analyze-folder', p),
  scrubFile: (p, level) => ipcRenderer.invoke('scrub-file', { path: p, level }),
  uncoverFile: (p) => ipcRenderer.invoke('uncover-file', p),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  saveText: (text, defaultName) => ipcRenderer.invoke('save-text', { text, defaultName }),
  // The window frame is drawn by the page; these replace the system buttons.
  windowCmd: (action) => ipcRenderer.send('window-cmd', action),
  isMaximized: () => ipcRenderer.invoke('window-is-maximized'),
  onWindowState: (fn) => ipcRenderer.on('window-state', (_e, s) => fn(s)),
  onMenu: (fn) => ipcRenderer.on('menu', (_e, action) => fn(action)),
  onOpenPath: (fn) => ipcRenderer.on('open-path', (_e, p) => fn(p)),
  onOpenPair: (fn) => ipcRenderer.on('open-pair', (_e, pair) => fn(pair)),
  onStatus: (fn) => ipcRenderer.on('status', (_e, text) => fn(text)),
  onLens: (fn) => ipcRenderer.on('lens', (_e, lens) => fn(lens)),
});
