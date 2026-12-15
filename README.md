# Bilby Browser 0.1.0

The browser Muse drives: real Chromium (Electron 45 / Chromium 156) with a local control API, ad and
tracker blocking built in, and a window Wyatt can watch and take over.
Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). API: [docs/API.md](docs/API.md).

## Install on the Dell (Kubuntu 26.04)

```bash
cd ~/Downloads
sudo apt install ./bilby-browser_0.1.0_amd64.deb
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
python3 test/e2e.py           # local test sites (TEST FIXTURE), own headless browser: 37 checks
python3 test/e2e.py --live    # real sites, against the running browser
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
