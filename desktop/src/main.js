// The reemail desktop app: one window onto the person's own reemail server. The server serves the
// web app; this process only chooses the server, keeps the window to it, and remembers the window.
//
// The window holds two views: the page (the server, or one of the app's own pages) and, only while an update is
// on offer or under way over the server's pages, a one-line strip beneath it (pages/update.html). The strip takes
// its height from the page rather than covering it, so the page's own legend stays in view.
import { app, BaseWindow, clipboard, Menu, WebContentsView, ipcMain, nativeTheme, screen, session, shell } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkCompat, checkServer, serverUrlFrom } from './check.js';
import { readSettings, writeSettings } from './settings.js';
import { createUpdater } from './updater.js';

const APP_ID = 'app.reemail.desktop';
const here = dirname(fileURLToPath(import.meta.url));
const pagesDir = join(here, 'pages');
const pagesUrl = pathToFileURL(`${pagesDir}/`).href;
// The strip's height: one line of the legend's type, with the legend's padding.
const BAR_HEIGHT = 40;
// Chromium's built-in PDF viewer (the same component extension id in Chrome and Electron).
const PDF_VIEWER = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';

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
  let view = null; // the page
  let bar = null; // the update strip, while it shows
  let barDismissed = false; // "not now" hides the strip until a newer build is offered, or the next launch
  let offered = null; // the build the strip last offered

  const updater = createUpdater({ onChange: updateChanged });
  const pageContents = () => view.webContents;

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

  // The server loads only when it was built for the same contract level as this app (see CLAUDE.md); otherwise the
  // cannot-reach page says which side needs updating.
  async function loadServer() {
    const target = server;
    const result = await checkCompat(target, session.defaultSession);
    // The window closed, or another server was chosen, while the check was out.
    if (!view || server !== target) return;
    if (result.ok) settle(pageContents().loadURL(server));
    else showOffline(result.reason);
  }

  function showConnect() {
    settle(pageContents().loadFile(join(pagesDir, 'connect.html'), server ? { query: { current: server } } : {}));
  }

  function showOffline(reason) {
    settle(pageContents().loadFile(join(pagesDir, 'offline.html'), { query: { address: server, reason } }));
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

  const paper = () => (nativeTheme.shouldUseDarkColors ? '#111111' : '#ebebeb');

  function newView() {
    const v = new WebContentsView({
      webPreferences: {
        preload: join(here, 'preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    v.setBackgroundColor(paper());
    return v;
  }

  function layout() {
    const { width, height } = win.getContentBounds();
    const barHeight = bar ? BAR_HEIGHT : 0;
    view.setBounds({ x: 0, y: 0, width, height: height - barHeight });
    if (bar) bar.setBounds({ x: 0, y: height - barHeight, width, height: barHeight });
  }

  function createWindow() {
    win = new BaseWindow({
      ...windowBounds(settings.window),
      minWidth: 520,
      minHeight: 420,
      title: 'reemail',
      backgroundColor: paper(),
      // Windows and Linux: the menu bar appears when Alt is pressed.
      autoHideMenuBar: true,
    });
    view = newView();
    win.contentView.addChildView(view);
    layout();
    win.on('resize', layout);
    if (settings.window?.maximized) win.maximize();

    win.on('close', () => {
      settings = { ...settings, window: { ...win.getNormalBounds(), maximized: win.isMaximized() } };
      writeSettings(settings);
    });
    win.on('closed', () => {
      // A BaseWindow does not close its views' pages itself.
      view.webContents.close();
      if (bar) bar.webContents.close();
      win = null;
      view = null;
      bar = null;
    });
    win.on('focus', () => pageContents().focus());

    view.webContents.on('did-navigate', () => showBar());
    view.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      // -3 is a load that was replaced or cancelled, by this app or by the page.
      if (!isMainFrame || code === -3 || !isServer(url)) return;
      console.warn(`reemail: could not load ${new URL(url).origin}: ${description}`);
      showOffline('unreachable');
    });
    view.webContents.on('did-navigate', (_e, url, status) => {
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
    // Frames inside the server's pages (mail is shown in one) also hold about: and data: documents, and a PDF
    // attachment is shown by Chromium's built-in PDF viewer, which runs in a frame of its own.
    if (!isMainFrame && (/^(about|data):/.test(url) || url.startsWith(PDF_VIEWER))) return;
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
    } else {
      if (params.selectionText) items.push({ role: 'copy' });
      if (params.mediaType === 'image' && params.hasImageContents) {
        items.push({ label: 'Copy Image', click: () => contents.copyImageAt(params.x, params.y) });
      }
      // A link to the server itself is one of reemail's own controls (a file to open), not something to pass on.
      if (params.linkURL && !isServer(params.linkURL)) {
        items.push({ label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) });
      }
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
  ipcMain.handle('reemail:update-status', (event) => {
    fromOwnPage(event);
    return updater.status();
  });
  ipcMain.handle('reemail:update', (event) => {
    fromOwnPage(event);
    updater.install();
  });
  ipcMain.handle('reemail:update-later', (event) => {
    fromOwnPage(event);
    barDismissed = true;
    showBar();
  });

  // ── the update strip ──

  // It shows over the server's pages only: the app's own pages have the whole window to themselves, and the page
  // that says this app is too old for the server offers the update itself.
  function barWanted() {
    const { phase } = updater.status();
    if (!view || barDismissed || !isServer(pageContents().getURL())) return false;
    return phase === 'available' || phase === 'downloading' || phase === 'installing' || phase === 'failed';
  }

  function showBar() {
    if (!win) return;
    const wanted = barWanted();
    if (wanted && !bar) {
      bar = newView();
      win.contentView.addChildView(bar);
      settle(bar.webContents.loadFile(join(pagesDir, 'update.html')));
      layout();
    } else if (!wanted && bar) {
      win.contentView.removeChildView(bar);
      bar.webContents.close();
      bar = null;
      layout();
    }
  }

  function updateChanged(status) {
    // A newer build than the one put off brings the strip back.
    if (status.phase === 'available' && status.latest !== offered) {
      barDismissed = false;
      offered = status.latest;
    }
    for (const v of [view, bar]) {
      if (v && isOwnPage(v.webContents.getURL())) v.webContents.send('reemail:update', status);
    }
    showBar();
  }

  // ── menus ──

  // The page a menu command acts on: the main window's page (never the update strip), or a second window's.
  const contentsOf = (focused) => (focused === win ? pageContents() : focused.webContents);

  function reload(focused) {
    const contents = contentsOf(focused);
    // From the cannot-reach page, Reload tries the server again.
    if (contents.getURL().startsWith(`${pagesUrl}offline.html`)) loadServer();
    else contents.reload();
  }

  function zoom(focused, step) {
    const contents = contentsOf(focused);
    contents.setZoomLevel(step === 0 ? 0 : contents.getZoomLevel() + step * 0.5);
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
    const contents = contentsOf(focused);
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
        // Electron's own roles for these act on whichever view has focus, which may be the update strip; these act on the page.
        role: 'viewMenu',
        submenu: [
          { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: (_item, focused) => focused && reload(focused) },
          {
            label: 'Toggle Developer Tools',
            accelerator: isMac ? 'Alt+Cmd+I' : 'Ctrl+Shift+I',
            click: (_item, focused) => focused && contentsOf(focused).toggleDevTools(),
          },
          { type: 'separator' },
          { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: (_item, focused) => focused && zoom(focused, 0) },
          { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: (_item, focused) => focused && zoom(focused, 1) },
          { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: (_item, focused) => focused && zoom(focused, -1) },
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
    updater.start();
  });
  app.on('will-quit', () => updater.stop());
}

function serverFromEnv(value) {
  const server = serverUrlFrom(value);
  if (!server) throw new Error(`REEMAIL_SERVER is not an http(s) address: ${value}`);
  return server;
}
