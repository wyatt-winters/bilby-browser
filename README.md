# Bilby Browser 0.2.0

The browser Muse drives: real Chromium (Electron 45 / Chromium 156) with a local control API, ad and
tracker blocking built in, and a window Wyatt can watch and take over.
Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). API: [docs/API.md](docs/API.md).

## What it looks like

A dark, Brave-style browser with Bilby's own touches:
* **Tabs** with site icons, close buttons, a + for new tabs, and a dot on tabs Muse opened.
* **Address bar** with suggestions from your history and bookmarks, a padlock (or a warning on http), a star
  to bookmark, and the **Bilby Shields** button: blocked count, per-site on/off, what got blocked.
* **Bilby's face and "Bilby is driving"** at the top right. Take over / Hand back is right next to it. Using
  the toolbar (typing an address, switching tabs, new tab) takes over automatically.
* **New tab page:** Bilby, the clock, private search, your Google Workspace apps, most-visited sites, and
  lifetime stats (ads and trackers blocked, data and time saved).
* **Menu:** new tab, private tab, history, bookmarks, downloads, bookmarks bar, find, zoom, settings.
  Right-click menus, and the usual shortcuts (Ctrl+T/W/Shift+T/L/Tab/1-9/R/D/H/J/F, Ctrl +/-/0, F12).
  **Ctrl+Shift+Space** takes over or hands back.
* **Settings** (`bilby://settings`): search engine (DuckDuckGo, Brave Search, Startpage, Google), Workspace
  account and notifications, Shields (ads and trackers, ad spaces, tracking links, cross-site cookies,
  fingerprint protection, filter lists, sites with Shields down), Muse approvals, and clearing data.
  Bilby's own pages are off-limits to Muse.

## Google Workspace

* Google sign-in works: the browser presents itself as the Chrome it's built on.
* Gmail, Calendar, Drive, Docs, Sheets and Meet are on the bookmarks bar and the new tab page, and open
  in the account set in Settings (wyatt@winters-company.com).
* Meet gets the camera and mic after your OK. Screen sharing uses KDE's own screen picker.
* Gmail, Calendar, Chat and Meet can show desktop notifications; no other site can.
* Sign in once in a normal tab; Muse uses the same sign-in. **Send** in Gmail, **Share** in Drive, Reply,
  Post and Ctrl+Enter all ask you first.

## Install on the Dell (Kubuntu 26.04)

```bash
cd ~/Downloads
sudo apt install ./bilby-browser_0.2.0_amd64.deb
systemctl --user enable --now bilby-browser.service
```

It runs as a background service, so it's there whenever Muse needs it, and comes back if it crashes.
* **Where the window shows** (`"where"` in `~/.config/bilby-browser/settings.json`):
  * `desk` (default): on Muse's desk when that's on, otherwise on an invisible display.
  * `hidden`: always invisible.
  * `screen`: on your own screen.
* **To watch or take over:** open **Bilby Browser** from the app menu, or run `bilby-browser --show`.
  The strip at the top says **Bilby is driving** (teal). **Take over** (or Ctrl+Shift+T) pauses Muse.
  **Hand back to Bilby** lets it carry on from wherever you left the page.
* **Approvals:** Allow / Deny / Allow for this site today popups appear in the browser window for orders
  and payments, deleting accounts, downloads, site permissions and password fills. No answer in
  2 minutes = Deny.
* **Files:** downloads go to `~/BilbyBrowser/Downloads/`. To let Muse upload a file, put it in
  `~/BilbyBrowser/Uploads/`.

### Sign-ins for Muse

```bash
bilby-browser vault add ghl --site gohighlevel.com      # asks for the username and password
bilby-browser vault list
bilby-browser vault remove ghl
```

They're stored in KWallet. Muse asks for `ghl`, you approve, and the browser types it in. Muse never sees
the password, and it only fills on the matching site. One-time codes and passkeys are flagged to Muse, so
it asks you for them instead of getting stuck.

## How Muse connects

Bilby OS 0.17.0 gives Muse `browser_*` tools (open, look, read, forms, tables, click, type, select, check,
keys, scroll, screenshot with numbered labels, back, tabs, wait, dialog, sign_in, credentials, downloads,
upload, logs, site_blocking). They call this API on 127.0.0.1 with the token, from inside the Muse
connector on the Dell. Nothing about the browser is exposed to the internet.

Any other local program can use it too:

```bash
TOKEN=$(cat ~/.config/bilby-browser/token)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8790/v1/call \
     -d '{"method":"tabs.open","params":{"url":"https://example.com","wait":"networkidle"}}'
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8790/v1/page.snapshot -d '{}'
```

## Test

```bash
python3 test/e2e.py           # local test sites (TEST FIXTURE), own headless browser: 39 checks
python3 /opt/bilby-browser/resources/app/test/e2e.py --live    # on the Dell: real sites, against the running browser
```

`--live` drives a news site (checks ads were blocked), the-internet.herokuapp.com sign-in (after
`bilby-browser vault add herokuapp-test --site the-internet.herokuapp.com` with `tomsmith` /
`SuperSecretPassword!`), the httpbin.org form, a download, and a labeled screenshot.

## Build

```bash
npm install                    # Electron 45.7.0, @ghostery/adblocker 2.20.3, @mozilla/readability 0.6.0, ws 8.23.2
npm start                      # run from source
packaging/build-deb.sh         # packaging/dist/bilby-browser_<ver>_amd64.deb
```

## Uninstall

```bash
systemctl --user disable --now bilby-browser.service
sudo apt remove bilby-browser
rm -rf ~/.config/bilby-browser ~/.local/share/bilby-browser    # profiles, cookies, settings
```

## Limits in 0.1.0

* No passkeys/WebAuthn or hardware keys: those sign-ins are handed to you.
* Cross-origin iframes (some payment widgets) aren't in the snapshot: use a labeled screenshot and click
  by number.
* uBlock scriptlets aren't run, and fonts aren't normalized.
