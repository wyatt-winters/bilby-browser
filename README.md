# Bilby Browser 0.4.5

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

## Two copies: yours and Muse's

* **Yours:** the **Bilby Browser** icon in the app menu (`bilby-browser --mine`). It opens on your screen,
  keeps its own sign-ins, history and bookmarks (in `~/.local/share/bilby-browser/mine`), saves downloads to
  `~/Downloads`, and takes **extensions**. It has no control API, so Muse can't drive it or read it.
  Clicking the icon again opens a new tab. Right-click the icon for **New private tab**.
* **Muse's:** the background service. It runs on Muse's desk (or hidden), has the control API, and has no
  extensions: an extension can read and change every page, and those are the pages Muse acts on for you.
  To watch or take over, look at Muse's desk.

## Sleek window, profiles and Google sign-in (0.4.0)

* **No system title bar:** the tabs sit at the very top with Bilby's own minimize / maximize / close buttons.
  Drag the empty part of the tab row to move the window. Settings → General → Title bar → System brings
  KDE's bar back.
* **Profile button** (the round avatar left of the menu): **Sign in to Google** for the profile you're in,
  **Manage your Google Account**, add another Google account, and your profiles. It shows your Google
  photo once you're signed in.
* **Profiles:** each has its own sign-ins, cookies and extensions (history and bookmarks are shared). Click a
  profile to open a tab in it; new tabs follow the tab you're on. Tabs get a thin line in their profile's color
  once there's more than one. Remove a profile with the × next to it (its sign-ins and data go with it).
* **Light on CPU:** background tabs in your copy are throttled like Chrome's, idle tabs sleep after 10
  minutes, video decodes on the Intel GPU (VA-API), and the new tab page has no running animations. The
  Google account check only runs when you open the profile menu or visit a Google page.

## Extensions (your copy)

* **Menu → Extensions** (`bilby://extensions`) lists them, with **Get extensions** (the Chrome Web Store)
  and **Remove**. On the Web Store, **Add to Chrome** asks you first and shows what the extension can access.
* Extension buttons sit next to the downloads button; their pop-ups open inside the browser window, right under
  the button (0.4.3; before that they were separate windows KDE could close or hide). Click outside or press Esc to
  close one. Extension right-click
  items show in the page menu. They update by themselves.
* **Not every Chrome extension can run here.** Bilby Browser is built on Electron, which gives extensions the
  common Chrome APIs but not `chrome.debugger` or `chrome.tabGroups`. Extensions that drive the browser for an
  AI agent (Claude in Chrome and similar) need those at startup, so their background crashes and their button
  does nothing. Use them in Chrome. Ad blockers, password managers, dark mode, grammar and most others work.
* Extensions that open in Chrome's **side panel** (Claude, and others) open in a panel docked on the right of the
  page (0.4.4); click their button again, or Menu → Close side panel, to close it. Their pages get
  `chrome.sidePanel`. Background workers may still lack it, so an extension that relies on Chrome-only APIs
  (side panel from its worker, tab groups, the debugger) can be limited here.
* **Site permissions** in your copy (camera, microphone, location, notifications, screen sharing) are asked
  Chrome-style in a bubble under the address bar: Allow while visiting the site / Allow this time / Never
  allow. Click the icon left of the address to see or reset a site's permissions.
* Manifest V3 extensions only (the same as Chrome now). They don't run in private tabs.
* Your copy runs through XWayland so pop-ups can sit under their buttons; Wayland can't place them.

## Google Workspace

* Google sign-in works: the browser presents itself as the Chrome it's built on.
* Gmail, Calendar, Drive, Docs, Sheets and Meet are on the bookmarks bar and the new tab page. They open
  whichever Google account is signed in to the profile you're in (0.4.1 fixed links that put the email in
  the address, which Google refuses).
* Meet gets the camera and mic after your OK. Screen sharing uses KDE's own screen picker.
* Gmail, Calendar, Chat and Meet can show desktop notifications; no other site can.
* Sign in once in your copy (profile button → Sign in to Google) and once in Muse's copy; they're separate. **Send** in Gmail, **Share** in Drive, Reply,
  Post and Ctrl+Enter all ask you first.

## Install on the Dell (Kubuntu 26.04)

```bash
cd ~/Downloads
sudo apt install ./bilby-browser_0.4.5_amd64.deb
systemctl --user enable --now bilby-browser.service
```

It runs as a background service (`bilby-browser --service`), so it's there whenever Muse needs it, and comes
back if it crashes. It never needs your own session's display: on Muse's desk when that desk is really running,
otherwise on an invisible display (Xvfb), and it moves onto the desk within about 10 seconds of the desk
turning on. If it can't start at all, systemd stops trying after 6 attempts in 5 minutes instead of looping.
`curl http://127.0.0.1:8790/v1/health` answers `{"ok":true,"version":…}` without the token.
* **Where the window shows** (`"where"` in `~/.config/bilby-browser/settings.json`):
  * `desk` (default): on Muse's desk when that's on, otherwise on an invisible display.
  * `hidden`: always invisible.
  * `screen`: on your own screen.
* **To watch or take over:** look at Muse's desk (the app-menu icon now opens your own copy).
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
