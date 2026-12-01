# reemail desktop

The macOS, Windows and Linux apps. Each one is a window onto the person's own reemail server: it
shows the web app the server serves, so sorting done in any app or browser shows in all of them.
There is no second interface and no mail engine here.

## What it does

- **First run** asks for the server address and checks it by fetching
  `<address>/api/openapi.json` and reading its `info.title`, which must start with `reemail`.
  An address typed without a scheme gets `https://`. If the server redirects (http to https, or
  to its canonical host name), the app keeps the address it ended up at.
- The address and the window's size and position are kept in `settings.json` in the app's user
  data folder (`~/Library/Application Support/reemail` on macOS, `%APPDATA%\reemail` on Windows,
  `~/.config/reemail` on Linux). The sign-in cookie lives in the same folder, so people stay
  signed in.
- Only the server's own address loads in the window. Every other link, including links in mail,
  opens in the system browser. A link to the server itself that asks for a new window opens in a
  second app window, which is signed in.
- The server's pages may show notifications and write to the clipboard (the "Copy prompt"
  button). Every other permission is refused.
- If the server cannot be reached at launch or on reload (including a 502, 503 or 504 from a proxy
  in front of it), the app says so and offers to try again or change the server.
- Menus: the platform's standard ones, plus **Change server...** (in the app menu on macOS, the
  File menu on Windows and Linux) and **Reload**. On Windows and Linux the menu bar appears when
  Alt is pressed.

## Run it in development

```sh
npm install                     # in the repo root (desktop is an npm workspace)
cd desktop
npm start                       # uses the saved server, or shows the first-run page
REEMAIL_SERVER=http://127.0.0.1:8787 npm start   # this server for this run, without saving it
```

Pass `--user-data-dir=<folder>` after `npm start --` to keep a test profile apart from the real
one.

## Build it

```sh
cd desktop
npm run dist          # every target below
npm run dist:mac      # or one platform at a time
npm run dist:win
npm run dist:linux
```

Everything lands in `desktop/out/` (gitignored):

| Platform | Files |
| --- | --- |
| macOS, Apple silicon | `reemail-<version>-arm64.dmg`, `reemail-<version>-arm64-mac.zip` |
| macOS, Intel | `reemail-<version>.dmg`, `reemail-<version>-mac.zip` |
| Windows x64 | `reemail Setup <version>.exe` (installer), `reemail-<version>-win.zip` |
| Linux x64 | `reemail-<version>.AppImage`, `reemail_<version>_amd64.deb` |

All of them build on a Mac with nothing installed beyond `npm install`; electron-builder fetches
NSIS and the AppImage tools itself.

The app icon comes from `assets/icon.svg` in the repo root. After changing that file, run
`npm run icon` to redraw `build/icon.png` (Windows and Linux) and `build/icon-mac.png` (the same
artwork on Apple's icon grid, so it sits at the right size in the Dock), then look at both.

## The builds are unsigned

None of the builds is signed with a developer certificate, so each system warns the first time:

- **macOS**: the app has an ad-hoc signature only and is not notarised. The first time, macOS
  refuses to open it; go to System Settings, Privacy & Security, and choose Open Anyway. Or remove
  the download mark: `xattr -dr com.apple.quarantine /Applications/reemail.app`.
- **Windows**: SmartScreen says it protected the PC; choose More info, then Run anyway.
- **Linux**: nothing to approve. Make the AppImage executable (`chmod +x`). On Ubuntu 24.04 and
  later the AppImage may refuse to start because of AppArmor's rule on unprivileged user
  namespaces; the deb installs an AppArmor profile that deals with this, so prefer the deb there.

Windows shows notifications only for an app started from its Start menu shortcut, which the
installer creates. The portable zip has no shortcut, so notifications may not appear from it.
