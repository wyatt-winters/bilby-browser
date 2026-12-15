# Bilby Browser control API (v1)

Base: `http://127.0.0.1:8790` (port in `~/.config/bilby-browser/settings.json`). Localhost only.

**Auth:** `Authorization: Bearer <token>`, where the token is in `~/.config/bilby-browser/token` (0600).
Requests that carry an `Origin` header (web pages) get **403** even with the token. Missing or wrong
token gives **401**.

**Transport:**
* HTTP: `POST /v1/call` with `{"method": "page.snapshot", "params": {...}}`, or `POST /v1/page.snapshot`
  with the params as the body. `GET /v1/health` returns `{ok, version}` and is the only call that works without the token (never with an Origin header).
* WebSocket: `ws://127.0.0.1:8790/v1/ws` (same header). Send `{"id": 1, "method": "...", "params": {...}}`,
  get back `{"id": 1, "result": {...}}` or `{"id": 1, "error": {code, message, status}}`. Pushed events
  arrive as `{"event": name, "data": {...}}`: `hello`, `control`, `approval`, `dialog`, `download`,
  `tab_opened`.

**Status codes:** 200 with `ok:false` for page-level failures. 423 `paused` while Wyatt has control
(read-only methods still work, marked R below). 404 for an unknown method or tab. 400 for bad params.

`tab` is optional everywhere and defaults to the active tab.

## The result envelope (every page method)

```json
{
  "ok": true, "tab": 3, "url": "https://example.com/cart", "title": "Cart",
  "changed": { "navigated": true, "urlChanged": true, "titleChanged": true, "domMutations": 412,
               "dialogs": [{"type": "confirm", "message": "Remove item?"}],
               "newTabs": [4], "downloads": [{"name": "invoice.pdf", "file": "/home/wyatt/BilbyBrowser/Downloads/muse/invoice.pdf", "state": "completed"}] },
  "blocked": { "ads": 14, "trackers": 31, "total": 45, "paramsStripped": 1, "cookiesStripped": 0,
               "cosmeticRules": 212, "topBlockedHosts": ["securepubads.g.doubleclick.net (9)"], "heavy": true },
  "state": { "control": "agent", "paused": false, "dialog": null, "fileChooser": null,
             "otp": {"ref": "e7", "label": "Verification code"}, "challenge": false, "paymentForm": false,
             "passkey": null, "approvalPending": null, "recovered": null, "restoredFrom": null, "hint": "…" },
  "error": { "code": "stale_ref", "message": "e12 is gone (the page changed): take a new snapshot" }
}
```

`changed` is only present on actions. `dialogs` also lists `file_chooser`, `permission`,
`permission_answer` and `download` items. `approval: {kind, allowed, how}` is added when a step needed
Wyatt's OK.

**Error codes:** `stale_ref`, `not_visible`, `covered` (with what covers it), `disabled`, `dialog_open`,
`not_approved`, `use_vault`, `wrong_site`, `no_such_credential`, `not_a_password_field`, `no_such_option`,
`no_dialog`, `no_history`, `navigation_failed`, `timeout`, `page_error`, `page_unavailable`,
`path_not_allowed`, `internal_page` (Bilby's own pages are Wyatt's only), `bad_key`, `paused`, `unknown_method`, `no_such_tab`, `bad_params`.

## Browser and tabs

| Method | Params | Returns |
|---|---|---|
| `browser.status` R | – | `version, headless, control, tabs, active, api, downloadsDir, uploadsDir, blocking, approvalPending` |
| `settings.get` R | – | `settings` (the merged settings file) |
| `profiles.list` R | – | `profiles: ["muse", …]` |
| `tabs.list` R | – | `active, tabs: [{tab, profile, url, title, active, sleeping, loading, opener}]` |
| `tabs.open` | `url?, profile?="muse", background?=false, wait?: "load"\|"networkidle"\|"none", timeout?` | envelope |
| `tabs.switch` | `tab` | envelope |
| `tabs.close` | `tab` | `{ok, active}` |

Profiles are separate cookie jars on disk (`persist:<profile>`), so two accounts on one site don't collide.

## Navigation

| Method | Params | Notes |
|---|---|---|
| `page.navigate` | `url, wait?: "load"(default)\|"networkidle", timeout?` | Words without a dot become a search (the search engine setting). Tracking parameters are removed. `bilby://` pages are refused. |
| `page.back` / `page.forward` / `page.reload` | – | settles: load, then network quiet |
| `page.waitIdle` R | `quietMs?=500, timeout?=15000` | `idle, inflight`. Ignores WebSockets, EventSource, beacons, requests open > 5 s |
| `page.waitFor` R | `text? \| selector? \| ref?, state?: "visible"\|"hidden", timeout?=10000` | `found`, or `ok:false, error.code:"timeout"` |
| `page.state` R | – | the envelope, fresh |

## Reading the page

| Method | Params | Returns |
|---|---|---|
| `page.snapshot` R | `max?=400, viewportOnly?` | `elements: [{ref, role, name, type?, value?, checked?, selected?, expanded?, options?, href?, required?, disabled?, autocomplete?, offscreen?}], total, truncated, headings` |
| `page.text` R | `mode?: "readable"\|"full", maxChars?=20000` | `content: {title, byline, readable, text, headings[], links: [{text, href, context}], truncated}` |
| `page.forms` R | – | `forms: [{ref, name, action, method, payment, fields: [{ref, label, type, name, required, value, options, checked, autocomplete}], buttons: [{ref, name, submit}]}]` |
| `page.tables` R | `maxRows?=200` | `tables: [{caption, headers, rows (objects when headed), totalRows}]` |
| `page.screenshot` R | `full?, labels?, format?: "png"\|"jpeg", quality?, save?: true\|"file-only"` | `image: {format, base64, file?}`, `labels: [{n, ref, role, name, x, y}]` |
| `logs.console` R | `n?=50` | `entries: [{level, text, source?, t}]` |
| `logs.network` R | `n?=50, failedOnly?` | `entries: [{method, url, type, status, ms, error?, blocked?}]` |

Refs (`e12`) stay valid for the life of the document. Password values are never returned (only their length).

## Acting

| Method | Params | Notes |
|---|---|---|
| `act.click` | `ref` or `x, y`; `button?, double?, force?, human?` | Trusted mouse events. Asks Wyatt for money, destructive and send/share buttons (Gmail Send, Drive Share, Reply, Post). |
| `act.type` | `text, ref?, clear?=true, submit?, human?` | Refuses password fields (`use_vault`). `submit` = Enter, with the same money check on the form. |
| `act.press` | `keys` ("Enter", "ctrl+a", "shift+Tab", "PageDown", "F5"…), `repeat?` | Enter in a payment form, and Ctrl+Enter (send), ask first. |
| `act.select` | `ref, values` (text or value, string or array) | |
| `act.check` | `ref, checked?=true` | Returns `unchanged: true` if it already was. |
| `act.scroll` | `dy?=600, dx?` or `ref` | |
| `act.upload` | `paths: [...]`, `ref?` (or the pending file chooser) | Files only from `~/BilbyBrowser/Uploads` or `Downloads`. |
| `page.dialog` | `action: "accept"\|"dismiss", text?` | Alerts are accepted automatically and reported. |
| `page.evaluate` | `expression, world?: "isolated"(default)\|"main", settle?` | `value` (100 KB cap). The main world asks Wyatt first (`approvals.evalMainWorld`). |

`human: true` (or setting `humanInput`) moves the mouse along a path and types at 30–120 ms per key.

## Sign-in

| Method | Params | Notes |
|---|---|---|
| `vault.list` R | – | `credentials: [{ref, site}]`. Never secrets. |
| `vault.fill` | `ref, credential, part?: "username"\|"password"` | The page's site must match the credential's site. Wyatt approves. Returns `filled`, never the value. |

Wyatt adds credentials with `bilby-browser vault add REF --site example.com`. They're stored in KWallet
through the Secret Service.

## Blocking

| Method | Params | Returns |
|---|---|---|
| `blocker.stats` R | – | `blocked` (as in the envelope) |
| `blocker.site` | `host, enabled: false\|true` | Turns blocking off/on for a site (allowlist); reload after. |
| `blocker.lists` | `add?: url, remove?: url` | custom list URLs (https) |
| `blocker.update` | – | re-downloads the lists now: `updated, failed` |

## Downloads

| Method | Returns |
|---|---|
| `downloads.list` R | `folder, downloads: [{id, tab, url, file, name, size, state: waiting_for_approval\|downloading\|completed\|cancelled\|interrupted\|denied, approval}]` |

## Settings file (`~/.config/bilby-browser/settings.json`)

```json
{ "port": 8790, "where": "desk", "defaultProfile": "muse", "sleepAfterMinutes": 10, "humanInput": false,
  "approvals": { "money": "ask", "destructive": "ask", "send": "ask", "downloads": "ask", "permissions": "ask", "vault": "ask", "evalMainWorld": "ask" },
  "blocking": { "enabled": true, "autoUpdate": true, "customLists": [], "allowlist": [],
                "thirdPartyCookies": "block-trackers", "stripTrackingParams": true, "cosmetic": true },
  "fingerprint": { "normalize": true },
  "searchEngine": "duckduckgo", "showBookmarks": true,
  "workspace": { "account": "wyatt@winters-company.com", "notifications": true } }
```

Each approval can be `ask`, `allow` or `deny`. Muse's own shell is blocked from this file and the token.
