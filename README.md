# Bilby Browser

A sleek, dark browser built on Chromium's engine, with its own way of handling tabs:

- **The Tide:** tabs live in a vertical rail on the left. Drag tabs together to group them (swells), pin the
  ones you always need (moored), and let old ones sleep (foam). **Ctrl+K** (⌘K on Mac) finds any tab, page or
  bookmark; **Ctrl+Shift+E** shows every group at once; **Ctrl+Shift+S** puts two tabs side by side.
- **The dock:** web apps that live in a side panel and show new messages right in the rail. Muse, Google
  Messages and Slack come in the dock; **Add to dock** puts any site there (ChatGPT, Gmail, Notion…).
  Muse supports several accounts: switch, add or sign out from the arrow next to his name.
- **Bilby Shields:** ads, trackers and cross-site cookies blocked by default, with a per-site switch and a
  plain-words count in the address bar.
- **Private by default:** no telemetry, no account needed, private search (DuckDuckGo) by default.

## Download

Get the file for your computer from the **[latest release](https://github.com/wyatt-winters/bilby-browser/releases/latest)**:

| Computer | File |
|---|---|
| Mac with Apple chip (M1, M2, M3, M4) | `Bilby-Browser-<version>-mac-arm64.zip` |
| Windows 10 / 11 (64-bit) | `Bilby-Browser-<version>-windows-x64.zip` |
| Chromebook, Intel or AMD | `bilby-browser-chromebook_<version>_amd64.deb` |
| Chromebook, ARM (MediaTek, Snapdragon, Kompanio) | `bilby-browser-chromebook_<version>_arm64.deb` |
| Ubuntu / Debian Linux (64-bit) | `bilby-browser-chromebook_<version>_amd64.deb` |

Bilby Browser isn't signed by Apple or Microsoft yet, so the first launch needs one extra step (below).

## Install

### Mac (Apple chip)
1. Download the Mac zip and double-click it to unzip.
2. Drag **Bilby Browser** into your **Applications** folder.
3. Open **Terminal** (⌘Space, type Terminal) and paste this once:
   ```
   xattr -cr "/Applications/Bilby Browser.app" && codesign --force --deep -s - "/Applications/Bilby Browser.app"
   ```
4. Open Bilby Browser from Applications or Launchpad.

### Windows 10 / 11
1. Download the Windows zip, right-click it, **Extract All…**, and put the folder somewhere permanent
   (for example your user folder).
2. Open the folder and double-click **Bilby Browser.exe**.
3. If Windows says it protected your PC: click **More info**, then **Run anyway** (first time only).
4. To keep it handy: right-click **Bilby Browser.exe** → **Pin to taskbar**.

### Chromebook
1. Turn on Linux: **Settings → About ChromeOS → Developers → Linux development environment → Turn on**
   (on older Chromebooks: Settings → Advanced → Developers).
2. Find out your chip: open the **Terminal** app and run `dpkg --print-architecture`
   (`amd64` = Intel/AMD, `arm64` = ARM).
3. Download the matching `.deb`, open the **Files** app and move it into **Linux files**.
4. Double-click it and choose **Install**, or in Terminal:
   ```
   sudo apt install ./bilby-browser-chromebook_*_$(dpkg --print-architecture).deb
   ```
5. Open **Bilby Browser** from the launcher (in the **Linux apps** folder).

### Ubuntu / Debian Linux
```
sudo apt install ./bilby-browser-chromebook_*_amd64.deb
bilby-browser
```

## Using it
- **New tab:** Ctrl+T (⌘T) or **New Wave** at the bottom of the rail. **Close:** Ctrl+W.
- **Group tabs:** drag one tab onto another. Right-click a group to rename it, recolor it or collapse it.
- **Hide or slim the rail:** Ctrl+B (⌘B), or the ⋯ menu at the top of the rail.
- **Dock apps:** click an app under **Docked** to open it in the side panel; drag the panel's edge to resize.
  Right-click an app to remove it or to switch between its phone and desktop layout.
- **Your name:** click it on the home page ("Morning tide, …") to change it.
- **Light mode:** the moon button at the bottom of the rail.

## Updating
Download the new file from the [latest release](https://github.com/wyatt-winters/bilby-browser/releases/latest)
and install it the same way. Your tabs, groups, dock and sign-ins stay.

## For developers
Built with Electron 45 (Chromium 156). Run from source: `npm install && npm start`.
Builds: `packaging/build-mac.sh`, `packaging/build-windows.sh`, `packaging/build-chromeos.sh`,
`packaging/build-deb.sh` (the full Linux desktop package). More in [docs/DEVELOPER.md](docs/DEVELOPER.md).

MIT licensed. Filter lists in `lists/` keep their own licenses (EasyList: GPLv3 / CC BY-SA 3.0).
