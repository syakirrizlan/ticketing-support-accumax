# Accumax Support Desk — desktop app

A Windows program that opens the support desk in its own window, with a desktop and
Start menu shortcut. It keeps no data on the PC: it connects to the hosted site, so
every engineer sees the same tickets. It needs an internet connection.

## Install on a PC

1. Run `Accumax-Support-Desk-Setup-<version>.exe`.
2. Windows may show "Windows protected your PC" because the installer is not
   code-signed. Click **More info**, then **Run anyway**.
3. The app installs for the signed-in Windows user (no administrator rights needed)
   and opens. Sign in with your usual username and password.

To remove it: Windows **Settings → Apps → Installed apps → Accumax Support Desk → Uninstall**.
To update it: run a newer installer over the top.

Changes to the support desk itself reach the app straight away, with no reinstall,
because the app shows the hosted site.

## Build the installer

Needs Node.js 20+ and NSIS (`apt-get install nsis`, `brew install makensis` or `choco install nsis`).

```bash
cd desktop
npm ci
npm run dist
```

The installer is written to `desktop/dist/`. The **Desktop installer** GitHub Action
builds the same file and attaches it to the run as a download.

## Point it at a different address

Change `url` in `config.json`, raise `version` in `package.json`, and build again.
