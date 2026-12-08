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
| macOS, Apple silicon | `reemail-macos-arm64.dmg`, `reemail-macos-arm64.zip` |
| macOS, Intel | `reemail-macos-x64.dmg`, `reemail-macos-x64.zip` |
| Windows x64 | `reemail-windows-x64-setup.exe` (installer), `reemail-windows-x64.zip` |
| Linux x64 | `reemail-linux-x86_64.AppImage`, `reemail-linux-amd64.deb` |

All of them build on a Mac with nothing installed beyond `npm install`; electron-builder fetches
NSIS and the AppImage tools itself. On a Mac with the Developer ID certificate in the login keychain,
`npm run dist:mac` signs with it (hardened runtime, `build/entitlements.mac.plist`), and notarises too
when `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` are set. Without the certificate,
add `-- -c.mac.identity=- -c.mac.hardenedRuntime=false` for an ad-hoc signed build.

The app icon is the web app's tab icon, `web/favicon.svg`. After changing that file, run
`npm run icon` to redraw `build/icon.png` (Windows and Linux) and `build/icon-mac.png` (the same
artwork on Apple's icon grid, so it sits at the right size in the Dock), then look at both.

## CI, signing and updates

`.github/workflows/build.yml` builds all of the above for every pull request, and for every push to master
that changes what the apps are made from (`desktop/`, the lockfile, the workflow, `tools/notarize_dmg.sh`).
A push that changes only the server or the web app makes no new build: the app loads those from the server.
Builds of master are the ones people install:

- **macOS** builds are signed with the Developer ID, notarised and stapled: the apps by
  electron-builder, the disk images by `tools/notarize_dmg.sh`, which then has Gatekeeper check every
  image and every app in them and in the zips. Pull-request builds are signed ad hoc and not notarised.
  `tools/setup_macos_signing.sh` puts the certificate and Apple's notary credentials into the repo's
  secrets.
- **Windows** builds are not signed: SmartScreen says it protected the PC the first time; choose
  More info, then Run anyway.
- **Linux** builds need nothing approved. Make the AppImage executable (`chmod +x`). On Ubuntu 24.04
  and later the AppImage may refuse to start because of AppArmor's rule on unprivileged user
  namespaces; the deb installs an AppArmor profile that deals with this, so prefer the deb there.
- Every master build replaces the **continuous** release on GitHub, and goes to
  the update server (the repository variable `UPDATE_BASE_URL`) for the app's updater.

**Updates.** A master build checks that server at launch, every 30 minutes and after the computer wakes.
When a newer build is out (builds are versioned `0.1.<CI run number>`), a one-line strip under the page
offers it ("not now" puts it off until a newer one comes); one click downloads it, checks it and puts it
in place, and the new version opens. The updater is electron-updater, which downloads only the parts of
the new build that changed, using the `.blockmap` files electron-builder makes: usually a few MB rather
than the whole 110 MB. On macOS the first update after installing from the disk image downloads the
whole zip once, since there is no earlier download to compare with; the Windows installer and the
AppImage compare with themselves.

The server is not trusted with code: each channel file (`latest-mac.yml`, `latest.yml`,
`latest-linux.yml`) is signed in CI with an Ed25519 key whose public half is in `src/updater.js`, and
lists the SHA-512 of every file, which electron-updater checks. On macOS, Squirrel.Mac also refuses a
new app not signed by the same Developer ID. The Windows installer installs over the old version
silently; the AppImage replaces its own file. The deb does not update itself: install the new deb.
Development and pull-request builds have no updater.

`tools/setup_update_server.sh` sets the server up and puts its keys into the repo's secrets; the signing
key lives in `~/.config/reemail/update_signing_key.pem` on the owner's Mac (back it up: builds already
out there accept no other). CI uploads each build to a folder of its own in parts, under Cloudflare's
100 MB upload cap, and `packaging/update-server/join.sh` joins them on the server, so that the updater
can fetch byte ranges of each whole file. `latest.txt` and the parts beside it at the top of the server
are for apps from before electron-updater (version 0.1.0): they point at 0.1.24, the first build with
it, and nothing changes them, so an old app updates to that and carries on from there.

**Server compatibility.** Before it opens the server, the app asks it for `GET /api/compat` and opens it
only when both were built for the same level (`src/compat.json`, logged in the repo's `CLAUDE.md`).
Otherwise it says which one needs updating, and an app that is too old offers its update there.

Windows shows notifications only for an app started from its Start menu shortcut, which the
installer creates. The portable zip has no shortcut, so notifications may not appear from it.
