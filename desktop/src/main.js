// The reemail desktop app: one window onto the person's own reemail server. The server serves the
// web app; this process only chooses the server, keeps the window to it, and remembers the window.
import { app, BrowserWindow, Menu, ipcMain, nativeTheme, screen, session, shell } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkServer, serverUrlFrom } from './check.js';
import { readSettings, writeSettings } from './settings.js';

const APP_ID = 'app.reemail.desktop';
const here = dirname(fileURLToPath(import.meta.url));
const pagesDir = join(here, 'pages');
const pagesUrl = pathToFileURL(`${pagesDir}/`).href;

// Windows shows notifications only from an app with a user model id. The installer gives the
// app's shortcut this same id (electron-builder uses appId).
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

if (app.requestSingleInstanceLock()) {
  start();
} else {
  app.quit();
}

function start() {
  let settings = readSettings();
  // REEMAIL_SERVER (for development) wins over the saved address for this run.
  let server = process.env.REEMAIL_SERVER ? serverFromEnv(process.env.REEMAIL_SERVER) : (settings.server ?? null);
  let win = null;

  const isServer = (url) => server !== null && URL.parse(url)?.origin === new URL(server).origin;
  const isOwnPage = (url) => url.startsWith(pagesUrl);

  // ── loading what the window shows ──

  // A failed load is handled once, by the did-fail-load listener; the promise rejects with the
  // same failure (a Chromium net error, which carries an errno), so only anything else goes on.
  function settle(loading) {
    loading.catch((err) => {
      if (typeof err.errno !== 'number') throw err;
    });
  }

  function loadServer() {
    settle(win.loadURL(server));
  }

  function showConnect() {
    settle(win.loadFile(join(pagesDir, 'connect.html'), server ? { query: { current: server } } : {}));
  }

  function showOffline(reason) {
    settle(win.loadFile(join(pagesDir, 'offline.html'), { query: { address: server, reason } }));
  }

  function openStart() {
    if (server) loadServer();
    else showConnect();
  }

  // ── the window ──

  function windowBounds(saved) {
    const area = screen.getPrimaryDisplay().workArea;
    const size = { width: Math.min(1200, area.width), height: Math.min(820, area.height) };
    if (!saved) return size;
    const b = { x: saved.x, y: saved.y, width: saved.width, height: saved.height };
    // When the display it was on has gone (a laptop off its dock), keep the size and let the
    // system place the window.
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y);
    return visible ? b : { width: b.width, height: b.height };
  }

  function createWindow() {
    win = new BrowserWindow({
      ...windowBounds(settings.window),
      minWidth: 520,
      minHeight: 420,
      title: 'reemail',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#111111' : '#ebebeb',
      // Windows and Linux: the menu bar appears when Alt is pressed.
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(here, 'preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    if (settings.window?.maximized) win.maximize();

    win.on('close', () => {
      settings = { ...settings, window: { ...win.getNormalBounds(), maximized: win.isMaximized() } };
      writeSettings(settings);
    });
    win.on('closed', () => {
      win = null;
    });

    win.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      // -3 is a load that was replaced or cancelled, by this app or by the page.
      if (!isMainFrame || code === -3 || !isServer(url)) return;
      console.warn(`reemail: could not load ${new URL(url).origin}: ${description}`);
      showOffline('unreachable');
    });
    win.webContents.on('did-navigate', (_e, url, status) => {
      // A proxy in front of a server that is down (Tailscale serve, nginx) answers with its own page.
      if ([502, 503, 504].includes(status) && isServer(url)) showOffline('unreachable');
    });
  }

  function ensureWindow() {
    if (win) return;
    createWindow();
    openStart();
  }

  // ── links and navigation: only the server and the app's own pages load in a window ──

  function openOutside(url) {
    const parsed = URL.parse(url);
    if (parsed && ['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
      shell.openExternal(parsed.href);
      return;
    }
    console.warn(`reemail: did not open a link of type ${parsed ? parsed.protocol : 'unknown'}`);
  }

  function guard(details) {
    const { url, isMainFrame } = details;
    if (isServer(url) || isOwnPage(url)) return;
    // Frames inside the server's pages (mail is shown in one) also hold about: and data: documents.
    if (!isMainFrame && /^(about|data):/.test(url)) return;
    details.preventDefault();
    openOutside(url);
  }

  function contextMenu(contents, params) {
    const items = params.dictionarySuggestions.map((word) => ({
      label: word,
      click: () => contents.replaceMisspelling(word),
    }));
    if (items.length) items.push({ type: 'separator' });
    if (params.isEditable) {
      items.push(
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll' },
      );
    } else if (params.selectionText) {
      items.push({ role: 'copy' });
    }
    if (items.length) Menu.buildFromTemplate(items).popup();
  }

  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      // The server's own pages (an attachment, say) open in another window of the app, which is
      // signed in; a system browser would not be.
      if (isServer(url)) return { action: 'allow' };
      openOutside(url);
      return { action: 'deny' };
    });
    contents.on('will-frame-navigate', guard);
    contents.on('will-redirect', guard);
    contents.on('context-menu', (_e, params) => contextMenu(contents, params));
  });

  // ── the bridge for the app's own pages ──

  function fromOwnPage(event) {
    const url = event.senderFrame?.url;
    if (!url || !isOwnPage(url)) throw new Error(`reemail: refused a request from ${url}`);
  }

  ipcMain.handle('reemail:connect', async (event, address) => {
    fromOwnPage(event);
    if (typeof address !== 'string') throw new Error('reemail:connect needs an address');
    const result = await checkServer(address, session.defaultSession);
    if (!result.ok) return result;
    server = result.server;
    settings = { ...settings, server };
    writeSettings(settings);
    loadServer();
    return { ok: true };
  });
  ipcMain.handle('reemail:back', (event) => {
    fromOwnPage(event);
    loadServer();
  });
  ipcMain.handle('reemail:change-server', (event) => {
    fromOwnPage(event);
    showConnect();
  });

  // ── menus ──

  function reload(focused) {
    // From the cannot-reach page, Reload tries the server again.
    if (focused.webContents.getURL().startsWith(`${pagesUrl}offline.html`)) loadServer();
    else focused.webContents.reload();
  }

  function changeServer() {
    ensureWindow();
    showConnect();
    win.focus();
  }

  // Cmd-Z (Ctrl-Z) and Shift-Cmd-Z are text undo and redo while typing in a field, and reemail's own undo and redo
  // everywhere else. The Edit menu owns those keys (the page never sees them), so it asks the page which it is and
  // either undoes the typing or hands the keystroke to the page as if it had come straight there.
  async function undoOrRedo(focused, redo) {
    const contents = focused.webContents;
    const typing = await contents.executeJavaScript(
      "(() => { const el = document.activeElement; return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)); })()");
    if (typing) {
      if (redo) contents.redo();
      else contents.undo();
      return;
    }
    const mac = process.platform === 'darwin';
    await contents.executeJavaScript(
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: '${redo ? 'Z' : 'z'}', code: 'KeyZ', metaKey: ${mac}, ctrlKey: ${!mac}, shiftKey: ${redo}, bubbles: true, cancelable: true }))`);
  }

  function buildMenu() {
    const isMac = process.platform === 'darwin';
    const changeServerItem = { label: 'Change server...', click: changeServer };
    return Menu.buildFromTemplate([
      ...(isMac
        ? [{
            role: 'appMenu',
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              changeServerItem,
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          }]
        : []),
      {
        role: 'fileMenu',
        submenu: isMac ? [{ role: 'close' }] : [changeServerItem, { type: 'separator' }, { role: 'quit' }],
      },
      {
        label: 'Edit',
        submenu: [
          { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: (_item, focused) => focused && undoOrRedo(focused, false) },
          { label: 'Redo', accelerator: 'Shift+CmdOrCtrl+Z', click: (_item, focused) => focused && undoOrRedo(focused, true) },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          ...(isMac ? [{ role: 'pasteAndMatchStyle' }] : []),
          { role: 'delete' },
          { type: 'separator' },
          { role: 'selectAll' },
        ],
      },
      {
        role: 'viewMenu',
        submenu: [
          { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: (_item, focused) => focused && reload(focused) },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      { role: 'windowMenu' },
    ]);
  }

  // ── the app ──

  app.on('second-instance', () => {
    ensureWindow();
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', ensureWindow);

  app.whenReady().then(() => {
    // The server may show notifications and write to the clipboard (its "Copy prompt" button).
    // Nothing else is granted, and nothing to anyone else.
    const granted = (permission, url) =>
      (permission === 'notifications' || permission === 'clipboard-sanitized-write') && isServer(url);
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
      callback(granted(permission, details.requestingUrl));
    });
    ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => granted(permission, requestingOrigin));
    Menu.setApplicationMenu(buildMenu());
    ensureWindow();
  });
}

function serverFromEnv(value) {
  const server = serverUrlFrom(value);
  if (!server) throw new Error(`REEMAIL_SERVER is not an http(s) address: ${value}`);
  return server;
}
