// The bridge between the app's own two local pages and the main process. The window also loads
// the reemail server, and nothing here is offered to it: the server's web app needs no bridge.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('reemail', {
    // Resolves { ok: true } once the server starts loading, or { ok: false, reason } with
    // reason 'unreachable' or 'not_reemail'.
    connect: (address) => ipcRenderer.invoke('reemail:connect', address),
    back: () => ipcRenderer.invoke('reemail:back'),
    changeServer: () => ipcRenderer.invoke('reemail:change-server'),
  });
}
