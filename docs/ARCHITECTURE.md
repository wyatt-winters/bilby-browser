# Bilby Browser — architecture

An agent-first browser: Muse (persona Bilby) is the main operator, through a local JSON API. Wyatt can watch the
window live and take over at any moment. Version 0.1.0 (MVP).

## 1. Stack: Electron 45 (Chromium 156), one process tree, no forks

| Option | Control API | Network-layer blocking | Cost to build and maintain | Verdict |
|---|---|---|---|---|
| **Electron** (chosen) | Full Chrome DevTools Protocol per tab (`webContents.debugger`), plus Electron's own tab, session and download APIs | `session.webRequest` sees every request before it leaves (block, redirect, strip headers) | One JS codebase; Chromium security updates arrive with each Electron release | Best reliability per line of code |
| Tauri | WebKitGTK on Linux: no CDP, weak automation, different engine from what sites test against | Limited request interception on Linux | Small binary, but WebKitGTK breaks more sites and is slower to automate | Rejected |
| CEF (C++/Rust) | Same CDP, more plumbing | Same | Weeks of C++ glue; builds are hours long; we'd own the update pipeline | Not worth it for an MVP |
| Fork Chromium/Brave | Everything | Everything | Multi-hour builds, 100 GB checkouts, constant rebasing | Out of scope |

Electron gives real Chromium, so sites see a normal browser. `navigator.webdriver` stays `false`: CDP is attached
through Electron's debugger, not through `--enable-automation` or a WebDriver session. The Electron name is
removed from the user agent.

Trade-off: Electron's binary is about 100 MB compressed. Electron has no built-in WebAuthn UI on Linux, so passkey
sign-ins are detected and handed to Wyatt (see §6).

## 2. Process layout

```
bilby-browser (main process, Node)
 ├─ window (BaseWindow)
 │   ├─ UI strip (WebContentsView, local HTML): tabs, address, "Bilby is driving", Take over / Hand back
 │   └─ active tab (WebContentsView) — one per tab, each with CDP attached
 ├─ control API  127.0.0.1:8790  HTTP + WebSocket, bearer token from ~/.config/bilby-browser/token (0600)
 ├─ blocker      @ghostery/adblocker engines (ads, trackers) on session.webRequest + cosmetic CSS
 ├─ approvals    Allow / Deny / Allow for this site today, 2-minute timeout = Deny
 └─ vault        Secret Service (KWallet on Plasma) through secret-tool; secrets never cross the API
```

Page-side code runs in two places:
* **Isolated world** (world 999, invisible to the page's own scripts): snapshot, refs, readable text,
  forms and tables, number labels, one-time-code and payment detection. The page can't see or tamper with it.
* **Main world, before any page script** (`Page.addScriptToEvaluateOnNewDocument`): fingerprint normalization,
  and the passkey detector.

## 2b. The human side (0.2.0)

* The toolbar is its own local page (`src/ui/chrome.html`), above the active tab. Panels (Shields, downloads,
  menu, address suggestions) stretch it transparently over the page while open, so they can float over the page.
* Bilby's own pages are a privileged `bilby://` scheme served from `src/pages/`. Only those pages get the
  `bilbyPage` bridge: its preload checks the scheme, and the main process checks the sender's URL on every
  call. The settings page can only change a fixed list of settings, to valid values. The API refuses to
  navigate to, read, click or screenshot `bilby://` pages, so Muse can't read history or loosen its own approvals.
* History, bookmarks and lifetime Shields stats are small JSON files in the data folder. Private tabs use an
  in-memory partition and are never saved or put in history.
* Using the toolbar (address, tabs, back/forward, new tab, links from other apps) switches control to Wyatt.
  Keyboard shortcuts in a page only fire from the real keyboard, never from Muse's injected keys.
* Alerts and confirms go to Wyatt as native dialogs while he has control, and to Muse otherwise.
* Google Workspace: the user agent and client hints say Chrome (the engine is Chromium) so Google sign-in
  accepts the browser. Meet uses PipeWire screen capture with KDE's picker. Notifications are allowed only
  for Gmail, Calendar, Chat and Meet.

## 2c. Wyatt's own copy and extensions (0.3.0)

* One Electron app, two modes. `--mine` (the app-menu icon) runs with its own user-data folder
  (`~/.local/share/bilby-browser/mine`, config in `~/.config/bilby-browser/mine`), so the two copies never share
  cookies and each has its own single-instance lock. Both folders sit inside the ones Muse's file guard already
  blocks. The `mine` copy starts no control API, is always under human control, and saves to `~/Downloads`.
* Why two processes: Muse's copy draws on Muse's desk (X display :7) or Xvfb; one process can't put windows on
  two display servers, and before 0.3.0 the app-menu icon only focused Muse's window on a display Wyatt
  wasn't looking at.
* Extensions use `electron-chrome-web-store` (Web Store installs and updates, MV3 only, an approval dialog
  before each install showing its permissions) and `electron-chrome-extensions` (chrome.tabs, chrome.action,
  pop-ups, context menus). Both MIT. They're loaded only into the `mine` copy's main profile, never into
  Muse's copy or private tabs.
* The toolbar preload isn't sandboxed in the `mine` copy (it needs the extensions library to draw
  `<browser-action-list>`); context isolation stays on, and the toolbar only ever loads our own local file.
* The `mine` copy runs on XWayland so extension pop-up windows can be positioned under their buttons.

## 3. Control API design

* JSON-RPC style: `POST /v1/call {"method","params"}`, or the same over `ws://127.0.0.1:8790/v1/ws` with
  `id`s. The WebSocket also pushes events (navigation, dialogs, downloads, control changes, approvals).
* **Every action returns one envelope**: `ok`, `tab`, `url`, `title`, `changed` (navigated, URL or title
  changed, DOM mutations, new tabs, dialogs, downloads), `blocked` counts for the page, `state` (paused,
  one-time code waiting, passkey requested, challenge/CAPTCHA present, approval pending), and `error`.
* **Element refs** (`e12`) come from `page.snapshot` with role, accessible name and value. A ref stays the
  same for the life of the document (a WeakRef map in the isolated world), so the agent can reuse it across
  calls until the page navigates. A ref that no longer exists gives `stale_ref`, never a wrong click.
* **Input is trusted**: clicks and keys go through CDP `Input.dispatch*`, so they behave like a real mouse
  and keyboard (React, Vue and anti-bot scripts see real events). `human: true` adds human-like timing
  (mouse path, 30–120 ms per key).
* **Waits are deterministic**: `networkidle` counts in-flight requests from CDP and ignores WebSockets,
  EventSource, beacons/pings and any request open for longer than 5 s (long-polling, analytics).
* Spec: [API.md](API.md).

## 4. Ad and tracker blocking (native, network layer)

* Lists: EasyList + uBlock filters (**ads**), EasyPrivacy + uBlock privacy (**trackers**), uBlock unbreak
  (exceptions, both). A snapshot ships in the package so the first start works offline. Lists refresh
  weekly from their authors' URLs only; `blocking.autoUpdate: false` turns that off. Custom list URLs and a
  per-site allowlist are in settings and in the API.
* Every request goes through `session.webRequest.onBeforeRequest`: trackers engine, then ads engine
  (two engines so the counts say *what* was blocked). Main-frame navigations have tracking parameters
  removed (`utm_*`, `fbclid`, `gclid`, `msclkid`, …) by redirect.
* Third-party cookies: requests matched as trackers are blocked outright. `thirdPartyCookies: "block-all"`
  also strips Cookie/Set-Cookie from every cross-site subresource (stronger, can break embedded sign-ins).
* Cosmetic filtering: on each page, hostname-specific and generic hiding rules (including rules for the
  classes and ids actually present) are injected as a user stylesheet, so ad slots collapse.
* Fingerprint normalization (main world, before page scripts): one common screen size (1920×1080), 8 CPU
  threads, 8 GB memory, a generic WebGL vendor/renderer, and per-profile, per-day canvas noise (tiny,
  deterministic within a day). Fonts are not normalized in 0.1.0.
* Per page counts (`ads`, `trackers`, `params`, `cosmetic`) are in every result and `blocker.stats`.
* uBlock scriptlets (`##+js(...)`) are not run in 0.1.0: they'd inject list-provided code into pages.

## 5. Human co-pilot

* The UI strip is teal with **"Bilby is driving"** while the agent has control.
* **Take over** (button, or Ctrl+Shift+T in the window) flips it orange: "You have control". Every agent
  action then gets `paused` (HTTP 423). Read-only calls (snapshot, text, screenshot) still work, so Muse can
  watch. **Hand back** resumes; the agent continues from whatever page Wyatt left it on (refs are re-read).
* **Approvals** go to Wyatt as Allow / Deny / Allow for this site today; no answer in 2 minutes = Deny:
  * money: a click or submit whose text says pay/buy/purchase/place order/checkout/subscribe/donate/transfer…,
    or any submit in a form with card fields
  * send: Send / Reply / Forward / Post / Share / Invite buttons (Gmail, Drive sharing, social), and Ctrl+Enter
  * destructive: delete/close/cancel account, subscription, "permanently"
  * downloads, site permissions (camera, mic, location, clipboard), credential fills, `page.evaluate` in
    the page's own world
* Downloads go to `~/BilbyBrowser/Downloads/` and are reported with full paths. Uploads only come from
  `~/BilbyBrowser/Uploads/` or the downloads folder.
* CAPTCHA/challenge pages (reCAPTCHA, hCaptcha, Cloudflare Turnstile) are detected and reported in `state`,
  and the strip says "Waiting for you". **No solving.** Wyatt takes over, solves it and hands back.

## 6. Sign-in and credentials

* The browser never saves passwords (Chromium's password manager and autofill are off).
* `vault.fill {ref, credential}`: the main process reads the secret from the Secret Service (KWallet), checks
  that the page's site matches the credential's `site`, asks Wyatt, then types it into the field through
  CDP. The API response never contains the secret. Add credentials with `bilby-browser vault add`.
* One-time-code fields (`autocomplete="one-time-code"`, or short OTP/verification inputs) show as
  `state.otp` with the field's ref, so the agent can ask for the code instead of failing.
* Passkeys/WebAuthn: requests are detected and reported as `state.passkey` with
  `supported: false`. Electron has no WebAuthn UI on Linux, so Wyatt finishes that sign-in by taking over
  (phone passkey, or password). Hardware security keys aren't usable in 0.1.0.

## 7. Reliability

* Profiles are Chromium persistent partitions (`persist:<name>`) on disk: cookies and local storage
  survive restarts. Open tabs are saved on every navigation and restored at start.
* A crashed tab reloads itself (reported once as `state.recovered`). If the whole browser dies, its systemd
  user service restarts it and the tabs come back.
* Idle background tabs sleep after 10 minutes (the page is unloaded, the URL kept) and wake on the next call.
* Headed and headless use the same code: headless is the same window, unshown. With no display at all the
  launcher starts it inside Xvfb.

## 8. Security model

* The API listens on 127.0.0.1 only, needs the bearer token (constant-time compare) and refuses any request
  carrying an `Origin` header, so web pages can't reach it, even from the same machine.
* The token file is 0600 in Wyatt's home; Muse's Bilby connector reads it on the laptop. The API is not
  published anywhere.
* The agent can't approve its own approvals: they only appear in the window, never in the API.
* No telemetry, no crash reporting, no extensions, no component updates. The only network traffic the
  browser makes on its own is the weekly filter-list refresh (switchable off).
* Chromium's sandbox stays on (setuid `chrome-sandbox` in the package).

## 9. Known limits of 0.1.0

* Cross-origin iframes (e.g. some payment widgets) are visible in screenshots but not in the snapshot.
  Click them by coordinates from a labeled screenshot.
* No scriptlet injection, no font fingerprint normalization, no WebAuthn.
* Headless mode on a machine with no display needs Xvfb (the launcher handles it).
