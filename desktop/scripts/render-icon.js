// Renders web/favicon.svg (the tab icon, so the app and the web app look the same) into the PNGs electron-builder makes every platform's icon from:
//   build/icon.png      1024 px, the artwork edge to edge (Windows, Linux)
//   build/icon-mac.png  1024 px, the artwork at 824 px in the middle, Apple's icon grid, so it
//                       sits at the same size as other apps in the Dock
// Run with `npm run icon` (it runs in Electron, so the SVG is drawn by Chromium).
import { app, BrowserWindow } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(join(desktop, '..', 'web', 'favicon.svg'), 'utf8');
const SIZE = 1024;

async function render(win, artwork, out) {
  const pad = (SIZE - artwork) / 2;
  const html = `<!doctype html><html><body style="margin:0;background:transparent">
    <div style="position:absolute;left:${pad}px;top:${pad}px;width:${artwork}px;height:${artwork}px">${svg}</div>
    <style>svg{display:block;width:100%;height:100%}</style></body></html>`;
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  let image = await win.webContents.capturePage();
  if (image.getSize().width !== SIZE) image = image.resize({ width: SIZE, height: SIZE, quality: 'best' });
  writeFileSync(out, image.toPNG());
  console.log(`wrote ${out} (${image.getSize().width} x ${image.getSize().height})`);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true },
  });
  await render(win, SIZE, join(desktop, 'build', 'icon.png'));
  await render(win, 824, join(desktop, 'build', 'icon-mac.png'));
  app.quit();
});
