'use strict';
// Desktop window for the Accumax Support Desk. It holds no data of its own: it opens
// the hosted site (config.json) so every engineer works on the same tickets.
const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const path = require('node:path');

const HOME = new URL(require('./config.json').url);
const isOurs = (url) => { try { return new URL(url).origin === HOME.origin; } catch { return false; } };

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 900, minHeight: 600,
    title: 'Accumax Support Desk',
    backgroundColor: '#0e151b',
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });

  // Only the support desk opens inside the app; any other link goes to the normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isOurs(url)) return { action: 'allow' };
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (isOurs(url) || url.startsWith('file:')) return;
    e.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, allow) => allow(false));

  // No connection: show a small page with a retry button instead of a blank window.
  win.webContents.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) win.loadFile(path.join(__dirname, 'offline.html'), { query: { to: HOME.href } });
  });

  win.loadURL(HOME.href);
  win.on('closed', () => { win = null; });
}

const menu = Menu.buildFromTemplate([
  { label: 'App', submenu: [
    { label: 'Home', accelerator: 'Alt+Home', click: () => win && win.loadURL(HOME.href) },
    { label: 'Reload', accelerator: 'F5', click: () => win && win.loadURL(HOME.href) },
    { type: 'separator' },
    { label: 'About', click: () => dialog.showMessageBox(win, { type: 'info', title: 'Accumax Support Desk',
      message: `Accumax Support Desk ${app.getVersion()}`, detail: `Connected to ${HOME.host}` }) },
    { role: 'quit' },
  ] },
  { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
  { label: 'View', submenu: [{ role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
]);

// A second launch brings the open window forward instead of starting another copy.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => { Menu.setApplicationMenu(menu); createWindow(); });
  app.on('window-all-closed', () => app.quit());
}
