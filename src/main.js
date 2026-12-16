'use strict';
// Bilby Browser main process: window and toolbar, tabs, profiles, Bilby pages, persistence, downloads,
// permissions, Google Workspace support, and the control API.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { app, BaseWindow, WebContentsView, session, ipcMain, Menu, clipboard, shell, protocol, net, nativeImage, desktopCapturer, dialog } = require('electron');
const config = require('./config');
const { Tab } = require('./tab');
const { Blocker } = require('./blocker');
const { Approvals } = require('./approve');
const { Store } = require('./store');
const { startApi } = require('./api');
const { normalizeUrl, sanitizeProfile, ENGINES, engine, WORKSPACE } = require('./util');

const VERSION = require('../package.json').version;
// Where new versions are published. The browser asks GitHub once at start and every 6 hours (Wyatt's copy only);
// nothing about you is sent, and it never installs anything by itself.
const RELEASES = 'wyatt-winters/bilby-browser';
const argv = process.argv.slice(1);
// Headless = the same window, shown on an invisible X display (the launcher starts Xvfb for it), so pages
// render, take input and screenshot exactly as when Wyatt watches. Chromium skips work for hidden windows.
const HEADLESS = argv.includes('--headless') || process.env.BILBY_BROWSER_HEADLESS === '1';
const PAGES = path.join(__dirname, 'pages');
const ASSETS = path.join(__dirname, 'assets');
const INTERNAL = new Set(['newtab', 'history', 'bookmarks', 'downloads', 'settings', 'about', 'extensions']);
const MINE = config.MINE;
const MAC = process.platform === 'darwin';
const WIN = process.platform === 'win32';            // Wyatt's own copy: his screen, no API, extensions
const PRIVATE = 'private';
const SIDE_PANEL_WIDTH = 400;
const GOOGLE_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';   // Google sign-in only (tab.js)
const PROFILE_COLORS = ['#2bb5f0', '#ff9f1a', '#a78bfa', '#34d399', '#f87171', '#facc15', '#f472b6', '#2dd4bf'];
const WORKSPACE_NOTIFY = /(^|\.)(mail|calendar|chat|meet)\.google\.com$/;

if (argv.includes('--no-gpu') || process.env.BILBY_BROWSER_NO_GPU === '1') app.disableHardwareAcceleration();
if (process.env.BILBY_BROWSER_TEST_RESOLVE) {                     // tests only: map made-up hostnames to the local fixture server
  app.commandLine.appendSwitch('host-resolver-rules', process.env.BILBY_BROWSER_TEST_RESOLVE);
}
// No phone-home: no component updates, no background networking, no crash uploads, no field trials.
for (const s of ['disable-background-networking', 'disable-component-update', 'disable-domain-reliability',
  'disable-breakpad', 'no-pings', 'disable-sync', 'metrics-recording-only']) app.commandLine.appendSwitch(s);
app.commandLine.appendSwitch('disable-features', 'AutofillServerCommunication,OptimizationHints,MediaRouter,Translate,InterestFeedContentSuggestions,PasswordManagerOnboarding');
// Meet screen sharing on Wayland; video decoding on the Intel GPU (VA-API) instead of the CPU.
app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer,VaapiVideoDecoder,VaapiVideoDecodeLinuxGL,VaapiIgnoreDriverChecks,VaapiVideoEncoder');
app.setName(MINE ? 'Bilby Browser' : 'Bilby Browser (Muse)');
app.setPath('userData', config.paths.data);
protocol.registerSchemesAsPrivileged([{ scheme: 'bilby', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);

// When Bilby Browser was started from a terminal that's since closed, writing to it fails (EIO/EPIPE). That must
// never crash the browser: logging just stops.
let outGone = false;
for (const st of [process.stdout, process.stderr]) st.on('error', (e) => { if (['EIO', 'EPIPE', 'ENXIO'].includes(e.code)) outGone = true; });
process.on('uncaughtException', (e) => {
  if (e && ['EIO', 'EPIPE', 'ENXIO'].includes(e.code) && /write/.test(String(e.syscall || e.message))) { outGone = true; return; }
  try { if (!outGone) process.stderr.write(`[bilby-browser] uncaught: ${e && e.stack || e}\n`); } catch (_) { outGone = true; }
});
function log(msg) { if (outGone) return; try { process.stdout.write(`[bilby-browser] ${msg}\n`); } catch (_) { outGone = true; } }
const isInternal = (u) => /^bilby:/i.test(u || '');

class Manager {
  constructor() {
    this.tabs = new Map();
    this.order = [];
    this.active = null;
    this.nextId = 1;
    this.control = MINE ? 'human' : 'agent';   // "agent" | "human" (Wyatt's own copy is always his)
    this.waitingFor = null;            // why the toolbar says "Waiting for you"
    this.listeners = new Set();        // WebSocket clients for events
    this.downloads = [];
    this.newTabs = [];                 // tabs opened by pages since the last result
    this.closed = [];                  // recently closed tabs (Ctrl+Shift+T)
    this.permissionGrants = new Map(); // "origin|permission" -> true/false (this session)
    this.mine = MINE;
    this.store = new Store();
    this.store.seedWorkspace(config.settings().workspace.account);
    this.blocker = new Blocker(log, (kind) => this.store.count(kind));
    this.blocker.googleUA = GOOGLE_UA;
    const WAIT = { money: 'OK to spend money?', destructive: 'OK to delete?', send: 'OK to send?', downloads: 'OK to download?',
      permissions: 'site permission', vault: 'OK to sign in?', evalMainWorld: 'OK to run code?' };
    this.approvals = new Approvals(() => this.win, (p) => { this.waitingFor = p ? (WAIT[p.kind] || p.kind) : null; this.paintUi(); this.event('approval', p); });
    this.sessionsReady = new Set();
    this.chromeHeight = 88;
    this.rect = { x: 0, y: 88 };            // where pages go: right of The Tide rail, under the toolbar
    this.swells = [];                       // tab sets: { id, name, color, collapsed }
    this.split = null;                      // { a, b, ratio }: two waves side by side
    this.tide = { theme: 'dark', rail: 'open' };
    this.overlay = false;
    this.findOpen = false;
    this.find = null;
    const major = process.versions.chrome.split('.')[0];
    this.userAgent = MAC ? `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
      : WIN ? `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
      : `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
    // Google sign-in refuses browsers it can't identify, so Bilby presents itself as the Chrome it's built on.
    this.googleUA = GOOGLE_UA;
    this.uaMetadata = {
      brands: [{ brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }, { brand: 'Not)A;Brand', version: '99' }],
      fullVersionList: [{ brand: 'Chromium', version: process.versions.chrome }, { brand: 'Google Chrome', version: process.versions.chrome }, { brand: 'Not)A;Brand', version: '99.0.0.0' }],
      platform: MAC ? 'macOS' : WIN ? 'Windows' : 'Linux', platformVersion: MAC ? '15.0.0' : WIN ? '15.0.0' : '', architecture: MAC ? 'arm' : 'x86', model: '', mobile: false, bitness: '64', wow64: false,
    };
  }

  settings() { return config.settings(); }
  googleHost(h) { return Blocker.GOOGLE_HOST.test(h || '') && !Blocker.CHROME_APP.test(h || ''); }

  // Panels and docked apps look like a regular Chrome window to sites (same as tabs), so Google sign-in isn't refused
  // as "this browser may not be secure".
  chromeLike(wc, profile) {
    try {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      const seed = this.seed(profile || this.settings().defaultProfile);
      const src = fs.readFileSync(path.join(__dirname, 'page/stealth.js'), 'utf8').replaceAll('__SEED__', String(seed))
        .replaceAll('__NORMALIZE__', String(!!this.settings().fingerprint.normalize));
      const cdp = (m, p) => wc.debugger.sendCommand(m, p).catch(() => {});
      cdp('Emulation.setUserAgentOverride', { userAgent: this.userAgent, userAgentMetadata: this.uaMetadata });
      cdp('Page.enable', {}).then(() => cdp('Page.addScriptToEvaluateOnNewDocument', { source: src, runImmediately: true }));
    } catch (e) { log(`panel setup: ${e.message}`); }
    // Google sign-in from a panel happens in a normal tab (where Google always accepts it); when it's done and the
    // tab comes back to the panel's site, the tab closes and the panel reloads signed in.
    const toTab = (e, url) => {
      url = (e && e.url) || url;
      if (!/^https:\/\/accounts\.google\.com\//.test(url || '')) return;
      // Only the panel's own page moving to sign-in. Google sites also load accounts.google.com in hidden frames
      // (RotateCookiesPage, CheckCookie) to keep you signed in: those stay where they are.
      if (e && e.isMainFrame === false) return;
      if (/\/(RotateCookiesPage|CheckCookie|ServiceLoginAuth\/iframe|o\/oauth2\/iframe)/.test(url)) return;
      e.preventDefault();
      let back = ''; try { back = new URL(wc.getURL()).hostname; } catch (_) { /* blank */ }
      if (this.signInTab && this.tabs.has(this.signInTab.id) && Date.now() - this.signInTab.at < 3000) return;  // one tab per sign-in
      const t = this.open({ url, profile: profile || this.settings().defaultProfile });
      t.returnTo = { host: back, wc };
      this.signInTab = { id: t.id, at: Date.now() };
    };
    // the page itself, a redirect to Google, or a frame inside the panel (muse.ai shows in one)
    wc.on('will-navigate', toTab);
    wc.on('will-redirect', toTab);
    wc.on('will-frame-navigate', toTab);
  }
  log(m) { log(m); }

  seed(profile) {
    const day = new Date().toISOString().slice(0, 10);
    return crypto.createHash('sha256').update(`${profile}|${day}|${config.token()}`).digest().readUInt32LE(0);
  }

  event(name, data) {
    const msg = JSON.stringify({ event: name, data });
    for (const ws of this.listeners) { try { ws.send(msg); } catch (_) { /* gone */ } }
  }

  // ---- window and toolbar --------------------------------------------------------------------
  createWindow() {
    const icon = nativeImage.createFromPath(path.join(ASSETS, 'bilby-256.png'));
    // No system title bar by default: the tab strip is the top of the window, with our own window buttons.
    this.frameless = MAC || this.settings().titleBar !== 'system';
    this.win = new BaseWindow({ width: 1440, height: 920, minWidth: 640, minHeight: 420, show: true, title: 'Bilby Browser',
      backgroundColor: '#0c0e12', icon,
      // Mac: no title bar, the red/yellow/green buttons float over the rail's top corner
      ...(MAC ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 18 } } : { frame: !this.frameless }) });
    // The toolbar is our own local file. In Wyatt's copy its preload also draws the extension buttons, which
    // needs the extensions library, so that preload isn't sandboxed (context isolation stays on).
    this.ui = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'ui/preload.js'), contextIsolation: true, sandbox: !MINE,
      additionalArguments: MINE ? ['--bilby-mine', `--bilby-partition=${partition(this.settings().defaultProfile)}`] : [] } });
    this.ui.setBackgroundColor('#00000000');
    this.win.contentView.addChildView(this.ui);
    this.ui.webContents.loadFile(path.join(__dirname, 'ui/chrome.html'));
    this.ui.webContents.on('did-finish-load', () => this.paintUi());
    this.ui.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 3) log(`toolbar: ${e.message} (${e.lineNumber})`); });
    this.ui.webContents.on('before-input-event', (e, input) => { if (input.type === 'keyDown' && this.shortcut(input)) e.preventDefault(); });
    this.win.on('resize', () => this.layout());
    this.win.on('closed', () => { this.win = null; app.quit(); });
    this.win.on('focus', () => this.paintUi());
    this.win.on('blur', () => this.paintUi());
    for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) this.win.on(ev, () => this.paintUi());
    ipcMain.on('ui', (e, cmd, arg) => { if (e.sender === this.ui.webContents) this.uiCommand(cmd, arg); });
    ipcMain.on('bilby-sidepanel', (e, cmd, arg) => this.sidePanelMessage(e, String(cmd), arg));
    ipcMain.handle('ui-ask', (e, cmd, arg) => (e.sender === this.ui.webContents ? this.uiAsk(cmd, arg) : null));
    ipcMain.handle('page-ask', (e, cmd, arg) => {
      const u = (e.senderFrame && e.senderFrame.url) || '';
      if (!isInternal(u)) throw new Error('not a Bilby page');       // only bilby:// pages, never websites
      return this.pageAsk(e.sender, cmd, arg);
    });
    this.layout();
  }

  layout() {
    if (!this.win) return;
    if (this.extPopup) this.extPopup.place();
    const b = this.win.getContentBounds();
    const { x, y } = this.rect;
    // The toolbar and The Tide rail are one view that fills the window; pages sit on top of it in the content area.
    this.ui.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
    const spw = this.panelWidth(b.width - x);
    const w = Math.max(200, b.width - x - spw - (spw ? 6 : 0)), h = Math.max(100, b.height - y);   // 6px edge to drag the panel
    const vis = this.visibleTabs();
    if (vis.length === 2) {
      const r = Math.min(0.85, Math.max(0.15, this.split.ratio || 0.5)), gap = 6;
      const lw = Math.round((w - gap) * r);
      if (!vis[0].sleeping) vis[0].view.setBounds({ x, y, width: lw, height: h });
      if (!vis[1].sleeping) vis[1].view.setBounds({ x: x + lw + gap, y, width: w - lw - gap, height: h });
    } else if (vis[0] && !vis[0].sleeping) vis[0].view.setBounds({ x, y, width: w, height: h });
    if (this.sidePanel) this.sidePanel.view.setBounds({ x: b.width - spw, y, width: spw, height: h });
  }

  // Side panel width: Wyatt can drag its edge (saved); never more than 60% of the page area.
  panelWidth(area) {
    if (!this.sidePanel) return 0;
    const want = Number(this.tide.panelW) || SIDE_PANEL_WIDTH;
    return Math.round(Math.min(Math.max(300, want), Math.max(300, area * 0.6)));
  }

  // The waves on screen: the active one, plus its partner in split view.
  visibleTabs() {
    const a = this.tabs.get(this.active);
    if (!a) return [];
    const sp = this.split;
    if (sp && (sp.a === a.id || sp.b === a.id) && this.tabs.get(sp.a) && this.tabs.get(sp.b)) return [this.tabs.get(sp.a), this.tabs.get(sp.b)];
    return [a];
  }

  // Stacking: pages above the toolbar view, except while a menu or overlay is open (then the toolbar view is on top,
  // see-through where it has nothing to draw).
  stack() {
    if (!this.win) return;
    const cv = this.win.contentView;
    if (this.overlay) { cv.addChildView(this.ui); if (this.extPopup) cv.addChildView(this.extPopup.view); return; }
    cv.addChildView(this.ui);
    for (const t of this.visibleTabs()) if (!t.sleeping) cv.addChildView(t.view);
    if (this.sidePanel) cv.addChildView(this.sidePanel.view);
    if (this.extPopup) cv.addChildView(this.extPopup.view);
  }

  raiseUi() { this.stack(); }

  showTab(tab) {
    const prev = this.tabs.get(this.active);
    if (prev && prev !== tab) this.snapshot(prev);
    if (this.split && tab.id !== this.split.a && tab.id !== this.split.b && prev && (prev.id === this.split.a || prev.id === this.split.b)) {
      // leaving the split pair keeps the pair for later; nothing to do
    }
    this.active = tab.id;
    const vis = this.visibleTabs();
    for (const t of this.tabs.values()) if (!vis.includes(t) && !t.sleeping) this.detachView(t);
    for (const t of vis) if (t.sleeping) t.wake();
    if (this.extPopup) this.closeExtPopup();
    if (tab.extensible) { try { this.ext.get(tab.profile).extensions.selectTab(tab.wc); } catch (_) { /* not tracked */ } }
    this.stack();
    tab.lastUsed = Date.now();
    if (this.findOpen) this.closeFind();
    this.layout();
    this.paintUi();
  }

  // A small picture of a wave for the tide chart and collapsed swells (taken when you leave it).
  snapshot(t) {
    if (!t || t.sleeping || t.wc.isDestroyed()) return;
    t.wc.capturePage().then((img) => { if (!img.isEmpty()) { t.thumb = 'data:image/jpeg;base64,' + img.resize({ width: 320 }).toJPEG(62).toString('base64'); } }).catch(() => {});
  }

  detachView(tab) {
    try { if (this.win) this.win.contentView.removeChildView(tab.view); } catch (_) { /* not attached */ }
  }

  tabState(t) {
    const url = t.sleeping || t.pendingUrl ? (t.pendingUrl || t.lastUrl) : (t.wc.getURL() || t.lastUrl);
    return { id: t.id, title: t.sleeping ? t.lastTitle : (t.wc.getTitle() || t.lastTitle || ''), url, favicon: isInternal(url) ? 'bilby' : t.favicon,
      loading: !t.sleeping && t.wc.isLoading(), sleeping: t.sleeping, profile: t.profile, private: t.profile === PRIVATE, agent: !!t.byAgent,
      pinned: !!t.pinned, swell: this.swellOf(t), lastUsed: t.lastUsed || 0, thumb: !!t.thumb,
      riding: !!t.byAgent && this.control === 'agent' && Date.now() - (t.agentAt || 0) < 8000 };
  }

  paintUi() {
    if (!this.ui || this.ui.webContents.isDestroyed()) return;
    clearTimeout(this.paintTimer);
    this.paintTimer = setTimeout(() => this.paintNow(), 16);
  }

  paintNow() {
    if (!this.ui || this.ui.webContents.isDestroyed()) return;
    const s = this.settings();
    const a = this.tabs.get(this.active);
    const url = a ? (a.sleeping || a.pendingUrl ? (a.pendingUrl || a.lastUrl) : (a.wc.getURL() || a.lastUrl)) : '';
    let host = '';
    try { host = new URL(url).hostname; } catch (_) { /* about:blank */ }
    let waiting = this.waitingFor;
    if (!waiting && a && a.passkey) waiting = 'passkey sign-in';
    if (!waiting && a && a.challenge) waiting = 'solve the check';
    const live = a && !a.sleeping;
    this.ui.webContents.send('state', {
      tabs: this.order.map((id) => this.tabs.get(id)).filter(Boolean).map((t) => this.tabState(t)),
      active: this.active, control: this.control, waiting, url,
      secure: isInternal(url) ? 'internal' : url.startsWith('https:') ? 'https' : url.startsWith('http:') ? 'http' : 'none',
      canBack: live && a.wc.navigationHistory.canGoBack(), canFwd: live && a.wc.navigationHistory.canGoForward(),
      loading: live && a.wc.isLoading(), bookmarked: this.store.isBookmarked(url),
      blocked: live ? this.blocker.counts(a.wc.id) : {}, shieldsOn: s.blocking.enabled && !(host && this.blocker.allowed(host)),
      fingerprint: s.fingerprint.normalize, zoom: live ? Math.round(100 * Math.pow(1.2, a.wc.getZoomLevel())) : 100,
      downloads: this.downloads.slice(-20), bookmarks: this.store.bookmarks.data.items.slice(0, 40),
      showBookmarks: barMode(s.showBookmarks) === 'always' || (barMode(s.showBookmarks) === 'newtab' && /^bilby:\/\/newtab/i.test(url)),
      bookmarksMode: barMode(s.showBookmarks), find: this.find, mine: MINE,
      frameless: this.frameless, mac: MAC, maximized: !!(this.win && this.win.isMaximized()), focused: !!(this.win && this.win.isFocused()),
      extensions: !!(a && a.extensible), partition: a ? partition(a.profile) : "", profile: a ? a.profile : this.settings().defaultProfile,
      profiles: this.profileState(), sidePanel: this.sidePanel ? this.sidePanel.name : null,
      muse: MINE ? { ...(this.museState || {}), connected: !!this.museApi } : { connected: true, own: true },
      swells: this.swellList(), split: this.split, theme: this.tide.theme, rail: this.tide.rail, panelW: this.sidePanel ? this.panelWidth((this.win ? this.win.getContentBounds().width : 1200) - this.rect.x) : 0,
      userName: this.userName(), update: this.update && this.update.version ? this.update : null, version: VERSION,
      museAccounts: MINE ? { list: (this.tide.museAccounts || []).map(({ id, label }) => ({ id, label })), active: this.museAccount().id } : null,
      docks: MINE ? this.dockList().map(({ id, name, url }) => { const d = this.docks && this.docks.get(id); return { id, name, url: url || null,
        unread: d ? d.unread : 0, dot: d ? d.dot : false, mobile: !!(d && d.mobile), loaded: !!(d && d.loaded), started: !!d, open: !!(this.sidePanel && this.sidePanel.app === id),
        items: d ? d.items.map(({ id: i, title, body, time, seen }) => ({ id: i, title, body, time, seen })) : [] }; }) : [],
    });
  }

  // Toolbar commands. Anything that steers the browser (typing an address, switching tabs…) is Wyatt
  // taking over, so Muse pauses instead of fighting him for the page.
  uiCommand(cmd, arg) {
    const t = this.tabs.get(this.active);
    const steer = ['go', 'openbg', 'back', 'forward', 'reload', 'stop', 'newtab', 'private', 'close', 'switch', 'reopen', 'devtools', 'profileOpen', 'profileAdd', 'googleSignIn', 'googleManage'];
    // In Wyatt's own browser only steering one of Muse's tabs counts as taking over; his own tabs are just his.
    const steers = MINE ? (t && t.profile === 'bilby' && ['go', 'back', 'forward', 'reload', 'stop', 'close', 'devtools'].includes(cmd)) : steer.includes(cmd);
    if (steers && this.control !== 'human') this.setControl('human');
    switch (cmd) {
      case 'height': if (Number(arg) > 40 && Number(arg) !== this.chromeHeight) { this.chromeHeight = Number(arg); this.rect = { x: this.rect.x, y: this.chromeHeight }; this.layout(); } break;
      case 'rect': if (arg && Number(arg.y) > 30) { const r = { x: Math.max(0, Math.round(Number(arg.x) || 0)), y: Math.round(Number(arg.y)) };
        if (r.x !== this.rect.x || r.y !== this.rect.y) { this.rect = r; this.chromeHeight = r.y; this.layout(); } } break;
      case 'pin': { const x = this.tabs.get(Number(arg)); if (x) { x.pinned = !x.pinned; this.save(); this.paintUi(); } break; }
      case 'toSwell': this.toSwell(arg); break;
      case 'move': this.moveTab(arg); break;
      case 'swell': this.swellOp(arg); break;
      case 'dock': this.openDock(String(arg), false); break;
      case 'dockOpen': if (arg) this.openDock(String(arg.app), true, arg.id); break;
      case 'panelWidth': if (Number(arg) > 0) { this.tide.panelW = Math.round(Number(arg)); this.layout(); this.save(); this.paintUi(); } break;
      case 'dockLayout': if (arg && this.docks && this.docks.get(String(arg.app))) { this.setDockMobile(this.docks.get(String(arg.app)), !!arg.mobile, true); this.paintUi(); } break;
      case 'museConnect': this.museConnect(); break;
      case 'museDisconnect': this.museDisconnect(); break;
      case 'museAccount': this.museAccountOp(arg); break;
      case 'dockAdd': this.dockAdd(arg); break;
      case 'checkUpdate': this.checkUpdate(true); break;
      case 'getUpdate': if (this.update && this.update.file) this.installUpdate(); else if (this.update) this.open({ url: this.update.page }); break;
      case 'dockRemove': this.dockRemove(String(arg)); break;
      case 'userName': this.setUserName(arg); break;
      case 'newSwell': { const colors = ['#2DE1FF', '#FF6B5E', '#f2b632', '#34d399', '#a78bfa', '#ff8be8']; this.swells.push({ id: 'w' + Date.now().toString(36), name: String(arg || `Swell ${this.swells.length + 1}`).slice(0, 40), color: colors[this.swells.length % colors.length], collapsed: false, keep: true }); this.save(); this.paintUi(); break; }
      case 'split': this.splitWith(Number(arg)); break;
      case 'unsplit': this.split = null; this.showTab(this.tabs.get(this.active)); this.save(); break;
      case 'splitRatio': if (this.split) { this.split.ratio = Math.min(0.85, Math.max(0.15, Number(arg) || 0.5)); this.layout(); this.save(); } break;
      case 'sleepTab': { const x = this.tabs.get(Number(arg)); if (x && x.id !== this.active && !x.sleeping) { this.snapshot(x); setTimeout(() => { if (x.id !== this.active && !x.sleeping) { x.sleep(); this.paintUi(); } }, 300); } break; }
      case 'takeTab': { const x = this.tabs.get(Number(arg)); if (x) { this.setControl('human'); this.showTab(x); } break; }
      case 'theme': this.tide.theme = arg === 'light' ? 'light' : 'dark'; this.save(); this.paintUi(); break;
      case 'rail': this.tide.rail = ['slim', 'hidden'].includes(arg) ? arg : 'open'; this.save(); this.paintUi(); break;
      case 'overlay': if (!arg && this.extPopup) { this.closeExtPopup(); break; }
        this.overlay = !!arg; this.ui.setBackgroundColor('#00000000'); this.stack(); this.layout(); if (!arg && t && !t.sleeping) t.wc.focus(); break;
      case 'takeover': this.setControl('human'); break;
      case 'closeSidePanel': this.closeSidePanel(); break;
      case 'permAnswer': if (arg) this.answerPerm(String(arg.id), String(arg.answer)); break;
      case 'profileOpen': if (this.profile(String(arg))) this.open({ url: 'bilby://newtab', profile: String(arg) }); break;
      case 'profileAdd': try { this.addProfile(arg); } catch (_) { /* no name */ } break;
      case 'profileRemove': this.removeProfile(String(arg)); break;
      case 'profilePanel': { const a = this.tabs.get(this.active); if (a) this.refreshGoogle(a.profile); break; }   // no background checks: only when you look
      case 'googleSignIn': if (this.profile(String(arg))) {
        const p = this.profile(String(arg));
        const hint = !(p.google || []).length && p.id === this.settings().defaultProfile && this.settings().workspace.account;
        this.open({ profile: p.id, url: 'https://accounts.google.com/AddSession?continue=' + encodeURIComponent('https://mail.google.com/mail/') +
          (hint ? '&Email=' + encodeURIComponent(hint) : '') });
      } break;
      case 'googleManage': if (this.profile(String(arg))) this.open({ profile: String(arg), url: 'https://myaccount.google.com/' }); break;
      case 'win': if (this.win) {
        if (arg === 'min') this.win.minimize();
        else if (arg === 'max') { if (this.win.isMaximized()) this.win.unmaximize(); else this.win.maximize(); }
        else if (arg === 'close') this.win.close();
      } break;
      case 'handback': this.setControl('agent'); break;
      case 'switch': { const x = this.tabs.get(Number(arg)); if (x) this.showTab(x); break; }
      case 'close': this.close(Number(arg)); break;
      case 'newtab': this.open({ url: 'bilby://newtab', profile: this.lastHumanProfile() }); break;
      case 'private': this.open({ url: 'bilby://newtab', profile: PRIVATE }); break;
      case 'reopen': { const c = this.closed.pop(); if (c) this.open({ url: c.url, profile: c.profile }); break; }
      case 'go': if (t) this.navigateHuman(t, arg); break;
      case 'openbg': this.open({ url: normalizeUrl(String(arg), this.settings().searchEngine), profile: t ? t.profile : undefined, background: true }); break;
      case 'back': if (t && t.wc.navigationHistory.canGoBack()) t.wc.navigationHistory.goBack(); break;
      case 'forward': if (t && t.wc.navigationHistory.canGoForward()) t.wc.navigationHistory.goForward(); break;
      case 'reload': if (t) t.wc.reload(); break;
      case 'stop': if (t) t.wc.stop(); break;
      case 'bookmark': if (t) { this.store.toggleBookmark(t.wc.getURL(), t.wc.getTitle(), t.favicon); this.paintUi(); } break;
      case 'shields': this.setShields(t, !!arg); break;
      case 'bmbar': this.setSetting('showBookmarks', barMode(this.settings().showBookmarks) === 'always' ? 'newtab' : 'always'); break;
      case 'zoomIn': case 'zoomOut': case 'zoomReset': if (t) { const z = t.wc.getZoomLevel(); t.wc.setZoomLevel(cmd === 'zoomReset' ? 0 : Math.max(-3, Math.min(5, z + (cmd === 'zoomIn' ? 0.5 : -0.5)))); this.paintUi(); } break;
      case 'find': if (t && arg && arg.text) t.wc.findInPage(arg.text, { forward: arg.forward !== false, findNext: !!arg.next }); else if (t) { t.wc.stopFindInPage('clearSelection'); this.find = null; this.paintUi(); } break;
      case 'findClose': this.closeFind(); break;
      case 'showFile': if (arg) shell.showItemInFolder(String(arg)); break;
      case 'devtools': if (t) t.wc.openDevTools({ mode: 'detach' }); break;
      case 'shortcut': this.shortcut(parseKey(String(arg))); break;
      default:
    }
  }

  async uiAsk(cmd, arg) {
    if (cmd === 'suggest') return this.store.suggest(arg);
    if (cmd === 'thumbs') { const out = {}; for (const id of (Array.isArray(arg) ? arg : [])) { const t = this.tabs.get(Number(id)); if (t && t.thumb) out[t.id] = t.thumb; } return out; }
    if (cmd === 'snapActive') { const t = this.tabs.get(this.active); if (t && !t.sleeping) { const img = await t.wc.capturePage().catch(() => null); if (img && !img.isEmpty()) t.thumb = 'data:image/jpeg;base64,' + img.resize({ width: 320 }).toJPEG(62).toString('base64'); } return true; }
    if (cmd === 'siteInfo') return this.siteInfo();
    if (cmd === 'siteReset') return this.resetSitePerm(String(arg.origin), arg.key ? String(arg.key) : '');
    return null;
  }

  lastHumanProfile() {
    const t = this.tabs.get(this.active);
    return t && t.profile !== PRIVATE ? t.profile : this.settings().defaultProfile;
  }

  navigateHuman(t, input) {
    const u = normalizeUrl(String(input), this.settings().searchEngine);
    t.wc.loadURL(u).catch(() => {});
    t.wc.focus();
  }

  openFind() {
    this.findOpen = true;
    this.ui.webContents.send('openFind');
    this.ui.webContents.focus();
  }
  closeFind() {
    const t = this.tabs.get(this.active);
    if (t && !t.sleeping) t.wc.stopFindInPage('clearSelection');
    this.findOpen = false; this.find = null;
    if (this.ui) this.ui.webContents.send('closeFind');
  }

  setShields(t, on) {
    if (!t) return;
    let host = '';
    try { host = new URL(t.wc.getURL()).hostname; } catch (_) { return; }
    const s = JSON.parse(JSON.stringify(this.settings()));
    const list = new Set(s.blocking.allowlist || []);
    if (on) { for (const h of [...list]) if (host === h || host.endsWith('.' + h)) list.delete(h); } else list.add(host);
    s.blocking.allowlist = [...list];
    config.saveSettings(s);
    t.wc.reload();
  }

  setSetting(key, value) {
    const s = JSON.parse(JSON.stringify(this.settings()));
    const parts = key.split('.');
    let o = s;
    for (const p of parts.slice(0, -1)) o = o[p] = o[p] || {};
    o[parts[parts.length - 1]] = value;
    config.saveSettings(s);
    this.paintUi();
    return s;
  }

  // Keyboard shortcuts (Brave/Chrome style). Returns true when handled.
  shortcut(input) {
    const k = typeof input === 'string' ? input : keyName(input);
    const t = this.tabs.get(this.active);
    const map = {
      'ctrl+t': () => this.uiCommand('newtab'), 'ctrl+shift+n': () => this.uiCommand('private'),
      'ctrl+w': () => t && this.uiCommand('close', t.id), 'ctrl+f4': () => t && this.uiCommand('close', t.id),
      'ctrl+shift+t': () => this.uiCommand('reopen'),
      'ctrl+l': () => { this.ui.webContents.focus(); this.ui.webContents.send('focusUrl'); }, 'alt+d': () => map['ctrl+l'](), 'f6': () => map['ctrl+l'](),
      'ctrl+tab': () => this.cycle(1), 'ctrl+shift+tab': () => this.cycle(-1), 'ctrl+pagedown': () => this.cycle(1), 'ctrl+pageup': () => this.cycle(-1),
      'ctrl+r': () => this.uiCommand('reload'), 'f5': () => this.uiCommand('reload'), 'ctrl+shift+r': () => t && t.wc.reloadIgnoringCache(),
      'alt+arrowleft': () => this.uiCommand('back'), 'alt+arrowright': () => this.uiCommand('forward'),
      'ctrl+d': () => this.uiCommand('bookmark'), 'ctrl+shift+b': () => this.uiCommand('bmbar'),
      'ctrl+h': () => this.uiCommand('go', 'bilby://history'), 'ctrl+j': () => this.uiCommand('go', 'bilby://downloads'),
      'ctrl+shift+o': () => this.uiCommand('go', 'bilby://bookmarks'),
      'ctrl+f': () => this.openFind(), 'ctrl+=': () => this.uiCommand('zoomIn'), 'ctrl++': () => this.uiCommand('zoomIn'),
      'ctrl+shift++': () => this.uiCommand('zoomIn'), 'ctrl+-': () => this.uiCommand('zoomOut'), 'ctrl+0': () => this.uiCommand('zoomReset'),
      'f12': () => this.uiCommand('devtools'), 'ctrl+shift+i': () => this.uiCommand('devtools'),
      'ctrl+shift+space': () => this.toggleControl(),
      'ctrl+b': () => this.uiCommand('rail', this.tide.rail === 'open' ? 'hidden' : 'open'),
      'ctrl+k': () => this.uiOverlay('switcher'), 'ctrl+shift+e': () => this.uiOverlay('tide'),
      'ctrl+shift+s': () => (this.split ? this.uiCommand('unsplit') : this.splitWith(null)),
      'ctrl+shift+m': () => t && this.uiCommand('pin', t.id),
    };
    const vo = this.visualOrder();
    for (let i = 1; i <= 8; i++) map[`ctrl+${i}`] = () => { const id = vo[i - 1]; if (id) this.uiCommand('switch', id); };
    map['ctrl+9'] = () => { const id = vo[vo.length - 1]; if (id) this.uiCommand('switch', id); };
    if (map[k]) { map[k](); return true; }
    return false;
  }

  cycle(dir) {
    const vo = this.visualOrder();
    if (vo.length < 2) return;
    const i = vo.indexOf(this.active);
    this.uiCommand('switch', vo[(i + dir + vo.length) % vo.length]);
  }

  // ---- The Tide: swells (tab sets), moored waves, split view ----------------------------------
  swellOf(t) { return t.pinned || t.swell === '__shore' ? null : (t.swell && this.swells.some((s) => s.id === t.swell)) ? t.swell : t.byAgent ? 'bilby' : null; }
  swellList() {
    const list = this.swells.map((s) => ({ ...s }));
    if ([...this.tabs.values()].some((t) => this.swellOf(t) === 'bilby') && !list.some((s) => s.id === 'bilby')) list.unshift({ id: 'bilby', name: 'Bilby', color: '#C78BFF', bilby: true, collapsed: !!this.tide.bilbyCollapsed });
    return list;
  }
  // The order the rail shows: moored, then each swell, then the shore.
  visualOrder() {
    const tabs = this.order.map((id) => this.tabs.get(id)).filter(Boolean);
    const out = tabs.filter((t) => t.pinned).map((t) => t.id);
    for (const s of this.swellList()) for (const t of tabs) if (!t.pinned && this.swellOf(t) === s.id) out.push(t.id);
    for (const t of tabs) if (!t.pinned && !this.swellOf(t)) out.push(t.id);
    return out;
  }
  toSwell(arg) {
    if (!arg) return;
    const t = this.tabs.get(Number(arg.id));
    if (!t) return;
    t.pinned = false;
    if (arg.swell === 'new') {
      const colors = ['#2bb5f0', '#ff5fa2', '#f2b632', '#34d399', '#8b5cf6', '#ff9f1a', '#22d3ee'];
      const id = 'w' + Date.now().toString(36);
      this.swells.push({ id, name: String(arg.name || `Swell ${this.swells.length + 1}`).slice(0, 40), color: colors[this.swells.length % colors.length], collapsed: false });
      t.swell = id;
      const other = this.tabs.get(Number(arg.with));
      if (other) { other.pinned = false; other.swell = id; this.order = this.order.filter((x) => x !== t.id); this.order.splice(this.order.indexOf(other.id) + 1, 0, t.id); }
    } else t.swell = arg.swell === 'bilby' ? null : (arg.swell || null);
    if (arg.swell === 'bilby') t.byAgent = true;
    if (arg.swell === null && t.byAgent) t.swell = '__shore';      // a Bilby wave Wyatt pulled to the shore stays there
    this.tidyswells(); this.save(); this.paintUi();
  }
  moveTab(arg) {
    const t = arg && this.tabs.get(Number(arg.id));
    if (!t) return;
    this.order = this.order.filter((x) => x !== t.id);
    const at = arg.before != null ? this.order.indexOf(Number(arg.before)) : -1;
    this.order.splice(at >= 0 ? at : this.order.length, 0, t.id);
    if ('swell' in arg) { t.pinned = !!arg.pinned; if (!t.pinned) t.swell = arg.swell === 'bilby' ? null : arg.swell || (t.byAgent ? '__shore' : null); if (arg.swell === 'bilby') t.byAgent = true; }
    this.tidyswells(); this.save(); this.paintUi();
  }
  swellOp(arg) {
    if (!arg) return;
    if (arg.id === 'bilby') { if (arg.op === 'collapse') { this.tide.bilbyCollapsed = !this.tide.bilbyCollapsed; this.save(); this.paintUi(); } return; }
    const s = this.swells.find((x) => x.id === arg.id);
    if (!s) return;
    const members = [...this.tabs.values()].filter((t) => t.swell === s.id);
    if (arg.op === 'rename') s.name = String(arg.value || s.name).slice(0, 40);
    else if (arg.op === 'color' && /^#[0-9a-f]{6}$/i.test(arg.value || '')) s.color = arg.value;
    else if (arg.op === 'collapse') s.collapsed = arg.value == null ? !s.collapsed : !!arg.value;
    else if (arg.op === 'ungroup') { for (const t of members) t.swell = null; s.keep = false; }
    else if (arg.op === 'remove') { for (const t of members) t.swell = null; s.keep = false; }
    else if (arg.op === 'close') { s.keep = false; for (const t of members) this.close(t.id); }
    this.tidyswells(); this.save(); this.paintUi();
  }
  tidyswells() { this.swells = this.swells.filter((s) => s.keep || [...this.tabs.values()].some((t) => t.swell === s.id && !t.pinned)); }
  splitWith(id) {
    const a = this.tabs.get(this.active);
    if (!a) return;
    let b = id != null ? this.tabs.get(id) : null;
    if (!b || b === a) { const vo = this.visualOrder().filter((x) => x !== a.id); b = this.tabs.get(vo[Math.max(0, vo.indexOf(a.id))] ?? vo[0]); }
    if (!b) { b = this.open({ url: 'bilby://newtab', profile: a.profile, background: true }); }
    this.split = { a: a.id, b: b.id, ratio: 0.5 };
    this.showTab(a); this.save();
  }
  uiOverlay(name) { if (!this.ui) return; this.ui.webContents.focus(); this.ui.webContents.send('openOverlay', name); }


  setControl(who) {
    if (MINE && !this.museApi) who = 'human';          // Wyatt's copy: Muse only steers once Wyatt connects him
    if (this.control === who) return;
    this.control = who;
    if (who === 'human') { const t = this.tabs.get(this.active); if (t && !t.sleeping) t.wc.focus(); }
    this.paintUi();
    this.event('control', { control: who });
    log(`control: ${who}`);
  }
  toggleControl() { this.setControl(this.control === 'agent' ? 'human' : 'agent'); }

  // ---- Bilby pages (bilby://…) ---------------------------------------------------------------
  async pageAsk(sender, cmd, arg) {
    const s = this.settings();
    switch (cmd) {
      case 'stats': return this.store.lifetime();
      case 'tide': {                     // the home page: your swells, what's riding, what Muse is up to
        const tabs = this.order.map((id) => this.tabs.get(id)).filter((t) => t && t.wc !== sender).map((t) => ({ ...this.tabState(t), thumb: t.thumb || null }));
        const a = this.tabs.get(this.active);
        return { swells: this.swellList().map((x) => ({ ...x, count: tabs.filter((t) => t.swell === x.id).length })), tabs,
          mine: MINE, mac: MAC, control: this.control, userName: this.userName(), muse: MINE ? { ...(this.museState || {}), connected: !!this.museApi } : { connected: true }, blocked: a && !a.sleeping ? (this.blocker.counts(a.wc.id).total || 0) : 0 };
      }
      case 'muse.connect': await this.museConnect(); return true;
      case 'muse.disconnect': await this.museDisconnect(); return true;
      case 'tide.dock': this.openDock(String(arg), true); return true;
      case 'tide.setName': this.setUserName(arg); return this.userName();
      case 'tide.switch': { const t = this.tabs.get(Number(arg)); if (t) this.showTab(t); return true; }
      case 'tide.close': this.close(Number(arg)); return true;
      case 'tide.switcher': this.uiOverlay('switcher'); return true;
      case 'tide.chart': this.uiOverlay('tide'); return true;
      case 'topSites': {
        const top = this.store.topSites(8);
        return { top, workspace: WORKSPACE.map(([name, url]) => ({ name, url, icon: this.store.iconFor(url) })) };
      }
      case 'go': {
        const t = [...this.tabs.values()].find((x) => !x.sleeping && x.wc === sender);
        if (t) { if (this.control !== 'human') this.setControl('human'); this.navigateHuman(t, arg); }
        return true;
      }
      case 'settings.get': return { settings: s, engines: ENGINES, searchEngineName: engine(s.searchEngine).name };
      case 'settings.set': return this.pageSetSetting(arg);
      case 'history.search': return this.store.searchHistory(arg || '', 300);
      case 'history.delete': this.store.deleteHistory(arg); return true;
      case 'bookmarks.list': return this.store.bookmarks.data.items;
      case 'bookmarks.remove': this.store.removeBookmark(arg); this.paintUi(); return true;
      case 'bookmarks.rename': this.store.renameBookmark(arg.url, String(arg.title).slice(0, 200)); this.paintUi(); return true;
      case 'downloads.list': return { folder: config.paths.downloads, downloads: this.downloads };
      case 'downloads.show': shell.showItemInFolder(String(arg)); return true;
      case 'downloads.showFolder': shell.openPath(config.paths.downloads); return true;
      case 'lists.update': return this.blocker.update(true);
      case 'extensions.list': return this.extensionList(sender);
      case 'extensions.remove': return this.removeExtension(sender, String(arg));
      case 'extensions.store': {
        const t = [...this.tabs.values()].find((x) => !x.sleeping && x.wc === sender);
        if (t) this.navigateHuman(t, 'https://chromewebstore.google.com/category/extensions'); return true;
      }
      case 'clear': return this.clearData(arg);
      case 'about': return { 'Bilby Browser': VERSION + (MINE ? ' (yours)' : " (Muse's)"), Chromium: process.versions.chrome, Electron: process.versions.electron, V8: process.versions.v8,
        'Control API': MINE ? 'off (this is your own copy)' : `127.0.0.1:${s.port}`, 'Profiles and data': config.paths.data, Downloads: config.paths.downloads };
      default: throw new Error(`unknown ${cmd}`);
    }
  }

  // Only these settings can be changed from the settings page, and only to these kinds of values.
  pageSetSetting({ key, value }) {
    const bool = ['humanInput', 'blocking.enabled', 'blocking.cosmetic', 'blocking.stripTrackingParams',
      'blocking.autoUpdate', 'fingerprint.normalize', 'workspace.notifications'];
    const enums = { titleBar: ['bilby', 'system'], showBookmarks: ['newtab', 'always', 'never'], where: ['desk', 'hidden', 'screen'], searchEngine: ENGINES.map((e) => e.id),
      'blocking.thirdPartyCookies': ['block-trackers', 'block-all', 'allow'] };
    let ok = false;
    if (bool.includes(key)) { value = !!value; ok = true; }
    else if (enums[key]) ok = enums[key].includes(value);
    else if (/^approvals\.(money|destructive|send|downloads|permissions|vault|evalMainWorld)$/.test(key)) ok = ['ask', 'allow', 'deny'].includes(value);
    else if (key === 'blocking.allowlist') { value = (value || []).map(String).filter((h) => /^[a-z0-9.-]+$/i.test(h)); ok = true; }
    else if (key === 'blocking.customLists') { value = (value || []).map(String).filter((u) => /^https:\/\//.test(u)); ok = true; }
    else if (key === 'workspace.account') { value = String(value || '').trim(); ok = value === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value); }
    if (!ok) throw new Error(`can't set ${key} to that`);
    const s = this.setSetting(key, value);
    if (key === 'blocking.customLists') this.blocker.update(true).catch(() => {});
    return { settings: s, engines: ENGINES, searchEngineName: engine(s.searchEngine).name };
  }

  async clearData(what) {
    if (what === 'history') { this.store.deleteHistory('all'); return true; }
    for (const p of this.sessionsReady) {
      const ses = session.fromPartition(partition(p));
      if (what === 'cookies') await ses.clearStorageData();
      if (what === 'cache') await ses.clearCache();
    }
    return true;
  }

  // ---- profiles ----------------------------------------------------------------------------
  prepareSession(profile) {
    if (this.sessionsReady.has(profile)) return;
    this.sessionsReady.add(profile);
    const ses = session.fromPartition(partition(profile));
    ses.setUserAgent(this.userAgent);
    ses.setSpellCheckerEnabled(false);
    this.blocker.attach(ses);
    ses.protocol.handle('bilby', (req) => this.serveInternal(req));
    ses.setPermissionRequestHandler((wc, permission, cb, details) => this.permission(wc, permission, details).then(cb, () => cb(false)));
    ses.setPermissionCheckHandler((_wc, permission, origin, details) => {
      if (['fullscreen', 'clipboard-sanitized-write', 'pointerLock'].includes(permission)) return true;
      if (MINE) return this.siteAllowed(origin, permission, details && details.mediaType ? [details.mediaType] : null) === true;
      if (permission === 'notifications') return this.notifyAllowed(origin);
      return this.permissionGrants.get(`${origin}|${permission}`) === true;
    });
    // Screen sharing (Google Meet "Present"): KDE's own picker chooses the screen or window, after Wyatt's OK.
    ses.setDisplayMediaRequestHandler(async (request, cb) => {
      const r = MINE ? { allowed: await this.askSite(request.securityOrigin, 'display-capture', null, request.frame && request.frame.top ? request.frame.top : null) }
        : await this.approvals.ask('permissions', hostOf(request.securityOrigin), 'It wants to share your screen');
      if (!r.allowed) return cb({});
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] });
        cb(sources[0] ? { video: sources[0] } : {});
      } catch (_) { cb({}); }
    }, { useSystemPicker: true });
    ses.on('will-download', (e, item, wc) => this.download(item, wc, profile));
    if (profile !== PRIVATE) {
      this.ensureProfile(profile);
      if (MINE) this.setupExtensions(profile).catch((e) => log(`extensions unavailable: ${e.message}`));
    }
  }

  notifyAllowed(origin) {
    try { return this.settings().workspace.notifications && WORKSPACE_NOTIFY.test(new URL(origin).hostname); } catch (_) { return false; }
  }

  serveInternal(req) {
    const u = new URL(req.url);
    if (u.hostname === 'assets') {
      const f = path.basename(u.pathname);
      if (f.endsWith('.woff2')) {             // fonts load cross-origin (bilby://assets from bilby://newtab)
        let data; try { data = fs.readFileSync(path.join(ASSETS, 'fonts', f)); } catch (_) { return new Response('', { status: 404 }); }
        return new Response(data, { headers: { 'Content-Type': 'font/woff2', 'Access-Control-Allow-Origin': '*' } });
      }
      const dir = f.endsWith('.css') ? PAGES : ASSETS;
      return net.fetch('file://' + path.join(dir, f));
    }
    const page = INTERNAL.has(u.hostname) ? u.hostname : 'newtab';
    return net.fetch('file://' + path.join(PAGES, `${page}.html`));
  }

  async permission(wc, permission, details) {
    if (['fullscreen', 'clipboard-sanitized-write', 'pointerLock'].includes(permission)) return true;
    let origin = '';
    try { origin = new URL(details.requestingUrl || wc.getURL()).origin; } catch (_) { /* opaque */ }
    if (MINE) return this.askSite(origin, permission, details.mediaTypes || null, wc);
    if (permission === 'notifications') return this.notifyAllowed(origin);
    const key = `${origin}|${permission}`;
    if (this.permissionGrants.has(key)) return this.permissionGrants.get(key);
    const tab = this.tabByWc(wc);
    if (tab) tab.dialogsSeen.push({ type: 'permission', permission, origin });
    const host = hostOf(origin);
    const r = await this.approvals.ask('permissions', host, `It wants: ${permission}${details.mediaTypes ? ' (' + details.mediaTypes.join(', ') + ')' : ''}`);
    this.permissionGrants.set(key, r.allowed);
    if (tab) tab.dialogsSeen.push({ type: 'permission_answer', permission, origin, allowed: r.allowed, how: r.how });
    return r.allowed;
  }

  // ---- site permissions (Wyatt's copy): Chrome-style Allow / Block, asked in the toolbar ------------
  // Asked in a bubble under the address bar, drawn by the toolbar itself, so the desktop can't hide it behind
  // the window. "Allow" and "Block" are remembered per site; "Allow this time" lasts until the tab closes.
  sitePerms() {
    if (!this._sitePerms) {
      try { this._sitePerms = JSON.parse(fs.readFileSync(path.join(config.paths.data, 'site-permissions.json'), 'utf8')); } catch (_) { this._sitePerms = {}; }
    }
    return this._sitePerms;
  }
  saveSitePerms() {
    const f = path.join(config.paths.data, 'site-permissions.json');
    try { fs.writeFileSync(f + '.tmp', JSON.stringify(this._sitePerms, null, 1)); fs.renameSync(f + '.tmp', f); } catch (_) { /* disk full */ }
  }
  // "media" splits into camera and microphone, as in Chrome.
  permKeys(permission, mediaTypes) {
    if (permission !== 'media') return [permission];
    const t = (mediaTypes && mediaTypes.length ? mediaTypes : ['audio', 'video']).map((m) => (m === 'video' ? 'camera' : 'microphone'));
    return [...new Set(t)];
  }
  // true / false when remembered (or allowed this time), undefined when it has to ask
  siteAllowed(origin, permission, mediaTypes, explicitKeys) {
    origin = normOrigin(origin);
    // Picking a speaker comes with the microphone, as in Chrome (Meet checks it before joining).
    if (permission === 'speaker-selection') permission = 'media', mediaTypes = ['audio'];
    const keys = explicitKeys || this.permKeys(permission, mediaTypes);
    const saved = this.sitePerms()[origin] || {};
    const once = this.permOnce || (this.permOnce = new Map());
    let all = true;
    for (const k of keys) {
      const v = once.get(`${origin}|${k}`) || saved[k];
      if (v === 'block') return false;
      if (v !== 'allow') all = false;
    }
    return all ? true : undefined;
  }
  askSite(origin, permission, mediaTypes, wc) {
    origin = normOrigin(origin);
    const known = this.siteAllowed(origin, permission, mediaTypes);
    if (known !== undefined) return Promise.resolve(known);
    if (!origin || origin === 'null' || !this.ui) return Promise.resolve(false);
    const keys = this.permKeys(permission, mediaTypes);
    return new Promise((resolve) => {
      this.permQueue = this.permQueue || [];
      // Fold a request from the same site into the one already on screen (one bubble for "camera and microphone").
      const head = this.permQueue[0];
      if (head && head.origin === origin) {
        const before = head.keys.length;
        head.keys = [...new Set([...head.keys, ...keys])];
        const prev = head.resolve;
        head.resolve = (v) => { prev(v); resolve(v); };
        if (head.keys.length !== before) this.ui.webContents.send('permAsk', { id: head.id, host: head.host, keys: head.keys });
        return;
      }
      this.permQueue.push({ id: crypto.randomUUID(), origin, host: hostOf(origin), keys, resolve, wc });
      if (this.permQueue.length === 1) this.showPermAsk();
    });
  }
  showPermAsk() {
    const q = (this.permQueue || [])[0];
    if (!q || !this.ui) return;
    const t = q.wc && this.tabByWc(q.wc);
    if (t && t.id !== this.active) this.showTab(t);              // ask on the tab that wants it
    if (this.win && !this.win.isFocused()) this.win.focus();
    this.ui.webContents.send('permAsk', { id: q.id, host: q.host, keys: q.keys });
  }
  answerPerm(id, answer) {
    const q = (this.permQueue || [])[0];
    if (!q || q.id !== id) return;
    this.permQueue.shift();
    const allow = answer === 'allow' || answer === 'once';
    if (answer === 'allow' || answer === 'block') {
      const sp = this.sitePerms();
      sp[q.origin] = sp[q.origin] || {};
      for (const k of q.keys) sp[q.origin][k] = answer;
      this.saveSitePerms();
    } else if (answer === 'once') {
      for (const k of q.keys) this.permOnce.set(`${q.origin}|${k}`, 'allow');
    }
    q.resolve(allow);
    // Sites often ask several times at once (Meet asks for the microphone and the camera separately): settle every
    // waiting request this answer now covers, instead of showing the bubble again for each.
    this.permQueue = this.permQueue.filter((w) => {
      const known = this.siteAllowed(w.origin, null, null, w.keys);
      if (known === undefined && w.origin === q.origin && answer === 'dismiss') { w.resolve(false); return false; }
      if (known === undefined) return true;
      w.resolve(known);
      return false;
    });
    this.paintUi();
    if (this.permQueue.length) setTimeout(() => this.showPermAsk(), 150);
  }
  siteInfo() {
    const t = this.tabs.get(this.active);
    const origin = normOrigin(t ? t.wc.getURL() : '');
    return { origin, host: hostOf(origin), perms: (this.sitePerms()[origin] || {}) };
  }
  resetSitePerm(origin, key) {
    origin = normOrigin(origin);
    const sp = this.sitePerms();
    if (sp[origin]) { if (key) delete sp[origin][key]; else delete sp[origin]; if (sp[origin] && !Object.keys(sp[origin]).length) delete sp[origin]; }
    for (const k of [...(this.permOnce || new Map()).keys()]) if (k.startsWith(origin + '|') && (!key || k.endsWith('|' + key))) this.permOnce.delete(k);
    this.saveSitePerms();
    return this.siteInfo();
  }

  download(item, wc, profile) {
    const dir = MINE ? config.paths.downloads : path.join(config.paths.downloads, profile === PRIVATE ? 'private' : profile);
    fs.mkdirSync(dir, { recursive: true });
    const name = path.basename(item.getFilename()).replace(/[/\\]/g, '_') || 'download';
    let target = path.join(dir, name);
    for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, name.replace(/(\.[^.]*)?$/, ` (${i})$1`));
    item.setSavePath(target);
    item.pause();
    const tab = this.tabByWc(wc);
    const rec = { id: this.downloads.length + 1, tab: tab ? tab.id : null, url: item.getURL(), file: target, name: path.basename(target),
      size: item.getTotalBytes(), total: item.getTotalBytes(), received: 0, state: 'waiting_for_approval', started: Date.now() };
    this.downloads.push(rec);
    if (tab) tab.dialogsSeen.push({ type: 'download', file: rec.name });
    const byHuman = this.control === 'human';
    const go = (r) => {
      rec.approval = r.how;
      if (!r.allowed) { rec.state = 'denied'; item.cancel(); this.event('download', rec); this.paintUi(); return; }
      rec.state = 'downloading'; item.resume(); this.paintUi();
    };
    // Wyatt clicking a download himself doesn't need to approve it.
    if (byHuman) go({ allowed: true, how: 'Wyatt downloaded it' });
    else this.approvals.ask('downloads', hostOf(item.getURL()), `${rec.name}${rec.size > 0 ? ` (${Math.round(rec.size / 1024)} KB)` : ''}\nSaved to ${dir}`).then(go);
    item.on('updated', () => { rec.received = item.getReceivedBytes(); rec.total = item.getTotalBytes(); this.paintUi(); });
    item.on('done', (_e, st) => {
      if (rec.state === 'denied') return;
      rec.state = st === 'completed' ? 'completed' : st; rec.size = item.getReceivedBytes(); rec.finished = Date.now();
      this.event('download', rec); this.paintUi();
    });
  }

  // ---- tabs --------------------------------------------------------------------------------
  open({ url = 'about:blank', profile, background = false, opener = null, restored = false, byAgent = false } = {}) {
    profile = profile === PRIVATE ? PRIVATE : sanitizeProfile(profile || this.settings().defaultProfile);
    this.prepareSession(profile);
    const tab = new Tab(this, { id: this.nextId++, profile, url: normalizeUrl(url, this.settings().searchEngine), restored, partition: partition(profile) });
    tab.opener = opener;
    tab.byAgent = byAgent;
    this.tabs.set(tab.id, tab);
    const at = opener ? this.order.indexOf(opener) + 1 : this.order.length;
    this.order.splice(at > 0 ? at : this.order.length, 0, tab.id);
    if (opener) this.newTabs.push(tab.id);
    if (!background || !this.active) this.showTab(tab); else { this.detachView(tab); this.paintUi(); }
    this.save();
    this.event('tab_opened', { tab: tab.id, url, opener });
    return tab;
  }

  close(id) {
    const t = this.tabs.get(id);
    if (!t) return false;
    const url = t.sleeping ? t.lastUrl : t.wc.getURL();
    if (url && url !== 'about:blank' && t.profile !== PRIVATE) { this.closed.push({ url, profile: t.profile }); if (this.closed.length > 25) this.closed.shift(); }
    const idx = this.order.indexOf(id);
    t.close();
    this.tabs.delete(id);
    if (this.split && (this.split.a === id || this.split.b === id)) this.split = null;
    this.tidyswells();
    this.order = this.order.filter((x) => x !== id);
    if (this.active === id) {
      this.active = null;
      const next = this.tabs.get(this.order[Math.min(idx, this.order.length - 1)]);
      if (next) this.showTab(next); else this.open({ url: 'bilby://newtab' });
    }
    this.save(); this.paintUi();
    return true;
  }

  tab(id) {
    const t = id == null ? this.tabs.get(this.active) : this.tabs.get(Number(id));
    if (!t) return null;
    if (t.sleeping) t.wake();
    t.lastUsed = Date.now();
    return t;
  }
  tabByWc(wc) { for (const t of this.tabs.values()) if (!t.sleeping && t.wc === wc) return t; return null; }

  changed(tab, how) {
    if (how === 'navigated' && tab.returnTo && !tab.sleeping) {
      let h = ''; try { h = new URL(tab.wc.getURL()).hostname; } catch (_) { /* blank */ }
      // done with Google's sign-in pages: back to the site (or the extension's own site)
      if (h && !/^(accounts|myaccount|consent)\.google\.com$/.test(h) && !/(^|\.)gstatic\.com$/.test(h)) {
        const back = tab.returnTo.wc; tab.returnTo = null;
        setTimeout(() => { this.close(tab.id); if (back && !back.isDestroyed()) back.reload(); }, 600);
      }
    }
    if (how === 'navigated' && !tab.sleeping && /(^|\.)google\.com$/.test(hostOf(tab.wc.getURL()))) this.refreshGoogle(tab.profile, 1500);
    if (how === 'navigated' && tab.profile !== PRIVATE && !tab.sleeping) this.store.visit(tab.wc.getURL(), tab.wc.getTitle(), tab.favicon);
    if (how === 'title' && tab.profile !== PRIVATE && !tab.sleeping) this.store.titled(tab.wc.getURL(), tab.wc.getTitle(), tab.favicon);
    this.save(); this.paintUi();
  }

  // Open tabs survive restarts and crashes (private tabs don't).
  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      for (const prof of this.sessionsReady) if (prof !== PRIVATE) session.fromPartition(partition(prof)).cookies.flushStore().catch(() => {});
      const tabs = this.order.map((id) => this.tabs.get(id)).filter((t) => t && t.profile !== PRIVATE).map((t) => ({
        profile: t.profile, url: t.sleeping || t.pendingUrl ? (t.pendingUrl || t.lastUrl) : (t.wc.getURL() || t.lastUrl), title: t.lastTitle, active: t.id === this.active, byAgent: !!t.byAgent, pinned: !!t.pinned, swell: t.swell || null, id: t.id }));
      const f = config.paths.session;
      const sp = this.split && { a: this.split.a, b: this.split.b, ratio: this.split.ratio };
      try { fs.writeFileSync(f + '.tmp', JSON.stringify({ saved: Date.now(), tabs, swells: this.swells, tide: this.tide, split: sp }, null, 1)); fs.renameSync(f + '.tmp', f); } catch (_) { /* disk full */ }
    }, 250);
  }

  restore() {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(config.paths.session, 'utf8')); } catch (_) { /* first run */ }
    const list = (saved && saved.tabs || []).filter((t) => t.url && !t.url.startsWith('devtools:'));
    if (!(saved && Array.isArray(saved.swells))) this.swells = [{ id: 'work', name: 'Work', color: '#2DE1FF', collapsed: false, keep: true }, { id: 'saddleup', name: 'SaddleUp', color: '#FF6B5E', collapsed: false, keep: true }];
    if (!list.length) { this.open({ url: this.settings().startUrl }); return 0; }
    let activeTab = null;
    if (Array.isArray(saved.swells)) this.swells = saved.swells.filter((x) => x && x.id);
    if (saved.tide) this.tide = { ...this.tide, ...saved.tide };
    const ids = {};
    for (const t of list) {
      const tab = this.open({ url: t.url, profile: t.profile, background: true, restored: true, byAgent: t.byAgent });
      tab.lastTitle = t.title || ''; tab.pinned = !!t.pinned; tab.swell = t.swell || null; if (t.id != null) ids[t.id] = tab.id;
      if (t.active) activeTab = tab;
    }
    if (saved.split && ids[saved.split.a] && ids[saved.split.b]) this.split = { a: ids[saved.split.a], b: ids[saved.split.b], ratio: saved.split.ratio || 0.5 };
    this.tidyswells();
    this.showTab(activeTab || this.tabs.get(this.order[0]));
    return list.length;
  }

  // Idle background tabs sleep (page unloaded, URL kept) and wake on the next call.
  sleepIdle() {
    const limit = this.settings().sleepAfterMinutes * 60000;
    for (const t of this.tabs.values()) {
      if (t.id !== this.active && !t.sleeping && t.profile !== PRIVATE && Date.now() - t.lastUsed > limit && !t.wc.isCurrentlyAudible()) {
        t.sleep(); log(`tab ${t.id} is sleeping`); this.paintUi();
      }
    }
  }

  // ---- profiles -----------------------------------------------------------------------------
  // Each profile is its own cookie jar (its own Google sign-in and extensions); history and bookmarks are shared.
  // Tabs carry their profile, and a new tab opens in the profile of the tab you're on.
  profiles() {
    if (this._profiles) return this._profiles;
    let list = [];
    try { list = JSON.parse(fs.readFileSync(path.join(config.paths.data, 'profiles.json'), 'utf8')); } catch (_) { /* first run */ }
    const def = this.settings().defaultProfile;
    if (!Array.isArray(list)) list = [];
    if (!list.some((p) => p.id === def)) list.unshift({ id: def, name: MINE ? 'Wyatt' : 'Muse', color: PROFILE_COLORS[0] });
    this._profiles = list;
    return list;
  }
  saveProfiles() {
    const f = path.join(config.paths.data, 'profiles.json');
    try { fs.writeFileSync(f + '.tmp', JSON.stringify(this._profiles, null, 1)); fs.renameSync(f + '.tmp', f); } catch (_) { /* disk full */ }
  }
  profile(id) { return this.profiles().find((p) => p.id === id); }
  ensureProfile(id) {                 // the API can open tabs in new profiles; give them a place in the list
    if (id === PRIVATE || this.profile(id)) return;
    const list = this.profiles();
    list.push({ id, name: id.charAt(0).toUpperCase() + id.slice(1), color: PROFILE_COLORS[list.length % PROFILE_COLORS.length] });
    this.saveProfiles();
  }

  addProfile(name) {
    name = String(name || '').trim().slice(0, 40);
    if (!name) throw new Error('name it first');
    const list = this.profiles();
    const base = sanitizeProfile(name.replace(/\s+/g, '-'));
    let id = base === PRIVATE ? 'private-1' : base;
    for (let i = 2; this.profile(id); i++) id = `${base}-${i}`;
    list.push({ id, name, color: PROFILE_COLORS[list.length % PROFILE_COLORS.length] });
    this.saveProfiles();
    this.open({ url: 'bilby://newtab', profile: id });
    return id;
  }

  async removeProfile(id) {
    const p = this.profile(id);
    if (!p || id === this.settings().defaultProfile) return false;
    const r = await dialog.showMessageBox(this.win, { type: 'warning', buttons: ['Remove profile', 'Cancel'], defaultId: 1, cancelId: 1,
      title: 'Remove profile', message: `Remove the "${p.name}" profile?`,
      detail: 'Its tabs close, and its sign-ins, cookies, site data and extensions are deleted. History and bookmarks stay.' });
    if (r.response !== 0) return false;
    for (const t of [...this.tabs.values()]) if (t.profile === id) this.close(t.id);
    try { await session.fromPartition(partition(id)).clearStorageData(); } catch (_) { /* nothing stored */ }
    try { fs.rmSync(this.extensionsDir(id), { recursive: true, force: true }); } catch (_) { /* none */ }
    this._profiles = this.profiles().filter((x) => x.id !== id);
    this.saveProfiles(); this.paintUi();
    return true;
  }

  // Google accounts signed in to a profile: the same endpoint Chrome uses for its account menu. Asked only after you
  // visit a Google page or open the profile menu, never in the background.
  refreshGoogle(profile, soon = 0) {
    if (profile === PRIVATE || !this.profile(profile)) return;
    this.googleTimers = this.googleTimers || {};
    clearTimeout(this.googleTimers[profile]);
    this.googleTimers[profile] = setTimeout(async () => {
      try {
        const ses = session.fromPartition(partition(profile));
        const r = await ses.fetch('https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard',
          { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
        const accounts = parseGoogleAccounts(await r.text());
        const p = this.profile(profile);
        if (p && JSON.stringify(p.google || []) !== JSON.stringify(accounts)) { p.google = accounts; this.saveProfiles(); this.paintUi(); }
      } catch (_) { /* offline */ }
    }, soon);
  }

  profileState() {
    return this.profiles().map((p) => ({ id: p.id, name: p.name, color: p.color, google: (p.google || []).slice(0, 4),
      tabs: [...this.tabs.values()].filter((t) => t.profile === p.id).length }));
  }

  // ---- extensions (Wyatt's copy only) --------------------------------------------------------
  // Chrome Web Store extensions, per profile. Never in Muse's copy: an extension can read and change every page,
  // and Muse's pages are where he acts as Wyatt. Private tabs don't get them either, like Chrome.
  extensionsDir(profile) {
    return profile === this.settings().defaultProfile ? config.paths.extensions : `${config.paths.extensions}-${profile}`;
  }

  async setupExtensions(profile) {
    if (!MINE || profile === PRIVATE) return null;
    this.ext = this.ext || new Map();
    if (this.ext.has(profile)) return this.ext.get(profile);
    const { ElectronChromeExtensions } = require('electron-chrome-extensions');
    const { installChromeWebStore, uninstallExtension } = require('electron-chrome-web-store');
    const ses = session.fromPartition(partition(profile));
    const dir = this.extensionsDir(profile);
    // chrome.sidePanel has to be added before the extensions library's own preload, which freezes `chrome`.
    const spPreload = path.join(__dirname, 'ext-sidepanel-preload.js');
    try {
      ses.registerPreloadScript({ id: 'bilby-sidepanel-frame', type: 'frame', filePath: spPreload });
      ses.registerPreloadScript({ id: 'bilby-sidepanel-sw', type: 'service-worker', filePath: spPreload });
    } catch (e) { log(`side panel API unavailable: ${e.message}`); }
    const extensions = new ElectronChromeExtensions({
      session: ses,
      createTab: async (details) => {
        const t = this.open({ url: details.url || 'bilby://newtab', profile, background: details.active === false });
        return [t.wc, this.win];
      },
      selectTab: (wc) => { const t = this.tabByWc(wc); if (t) this.showTab(t); },
      removeTab: (wc) => { const t = this.tabByWc(wc); if (t) this.close(t.id); },
      createWindow: async (details) => {       // one window: a "new window" from an extension becomes a tab
        for (const u of [].concat(details.url || 'bilby://newtab')) this.open({ url: u, profile });
        return this.win;
      },
      removeWindow: () => {},
    });
    // Extension pop-ups open inside the browser window, anchored under their button (like Chrome), not as separate
    // windows: KDE closes or hides those, so the extension seemed to do nothing.
    const ba = extensions.api && extensions.api.browserAction;
    if (ba && typeof ba.activateClick === 'function') {
      const original = ba.activateClick.bind(ba);
      ba.activateClick = (details) => {
        try {
          const tab = details.tabId >= 0 ? ba.ctx.store.getTabById(details.tabId) : ba.ctx.store.getActiveTabOfCurrentWindow();
          const url = tab && ba.getPopupUrl(details.extensionId, tab.id);
          if (url) return this.openExtPopup(ses, details.extensionId, url, details.anchorRect);
          const side = this.sidePanelPath(ses, details.extensionId);
          if (side) return this.toggleSidePanel(ses, details.extensionId, side);
        } catch (e) { log(`extension pop-up: ${e.message}`); }
        return original(details);       // no pop-up: the extension's own click handler runs
      };
    }
    // Side panels that frame their own site (Muse shows muse.ai): only inside that panel, only for the extension's own hosts.
    if (this.blocker) this.blocker.allowEmbed = (d) => {
      const sp = this.sidePanel;
      if (!sp || !sp.extensionId || sp.app || sp.view.webContents.isDestroyed() || d.webContentsId !== sp.view.webContents.id) return false;
      const e = sp.view.webContents.session.extensions.getExtension(sp.extensionId);
      const hosts = ((e && e.manifest && e.manifest.host_permissions) || []).map((x) => (/^https?:\/\/([^/]+)\//.exec(String(x)) || [])[1]).filter(Boolean);
      let h = ''; try { h = new URL(d.url).hostname; } catch (_) { return false; }
      return hosts.some((x) => x === h || (x.startsWith('*.') && (h === x.slice(2) || h.endsWith(x.slice(1)))));
    };
    // An extension whose background script can't start here (it needs Chrome features this browser lacks) would be
    // retried on every tab event: after the first failure, stop retrying for this session.
    try {
      const sw = ses.serviceWorkers, orig = sw.startWorkerForScope.bind(sw), dead = new Set(), stub = { send() {} };
      sw.startWorkerForScope = (scope) => (dead.has(scope) ? Promise.resolve(stub)
        : orig(scope).catch(() => { dead.add(scope); log(`extension background stopped retrying: ${scope}`); return stub; }));
    } catch (_) { /* older Electron */ }
    const rec = { ses, extensions, uninstall: (id) => uninstallExtension(id, { session: ses, extensionsPath: dir }) };
    this.ext.set(profile, rec);
    if (!this.crxHandled) { ElectronChromeExtensions.handleCRXProtocol(this.ui.webContents.session); this.crxHandled = true; }
    for (const t of this.tabs.values()) if (t.profile === profile && !t.sleeping) this.tabCreated(t);
    await installChromeWebStore({
      session: ses, extensionsPath: dir, autoUpdate: true,
      beforeInstall: async (d) => {
        const perms = [...(d.manifest.permissions || []), ...(d.manifest.host_permissions || [])].map(String);
        const all = perms.some((x) => x === '<all_urls>' || x.startsWith('*://') || x.startsWith('http'));
        const r = await dialog.showMessageBox(this.win, {
          type: 'question', buttons: ['Add extension', 'Cancel'], defaultId: 1, cancelId: 1, icon: d.icon,
          title: 'Add extension', message: `Add "${d.localizedName}" to ${(this.profile(profile) || {}).name || profile}?`,
          detail: (all ? 'It can read and change everything on the websites you visit.\n' : '') +
            (perms.length ? `It asks for: ${perms.slice(0, 12).join(', ')}${perms.length > 12 ? '…' : ''}` : 'It asks for no special permissions.'),
        });
        if (r.response === 0) setTimeout(() => this.paintUi(), 1500);
        return { action: r.response === 0 ? 'allow' : 'deny' };
      },
    });
    ses.extensions.on('extension-loaded', () => this.paintUi());
    ses.extensions.on('extension-unloaded', () => this.paintUi());
    // Meta's Muse add-on can't run in this browser (it needs Chrome's debugger and tab-group features); Muse connects
    // directly instead ("Connect Muse"), so the add-on is removed once, as Wyatt asked.
    const MUSE_ADDON = 'jnakhhjmpmoohbjgfccbccfoifnmbdjd';
    if (!this.tide.museAddonRemoved && ses.extensions.getExtension(MUSE_ADDON)) {
      if (this.sidePanel && this.sidePanel.extensionId === MUSE_ADDON) this.closeSidePanel();
      await rec.uninstall(MUSE_ADDON).then(() => log('removed the Muse add-on (Muse connects directly now)')).catch((e) => log(`couldn't remove the Muse add-on: ${e.message}`));
      this.tide.museAddonRemoved = true; this.save();
    }
    log(`extensions (${profile}): ${ses.extensions.getAllExtensions().length} loaded`);
    this.paintUi();
    return rec;
  }

  openExtPopup(ses, extensionId, url, anchor) {
    const same = this.extPopup && this.extPopup.extensionId === extensionId;
    this.closeExtPopup();
    if (same || !this.win) return;                       // a second click on the same button closes it
    const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false,
      enablePreferredSizeMode: true } });
    view.setBackgroundColor('#ffffff');
    const pop = { extensionId, view, w: 360, h: 120, anchor: anchor || { x: 0, y: 0, width: 0, height: this.chromeHeight - 8 } };
    this.extPopup = pop;
    const place = () => {
      if (this.extPopup !== pop || !this.win) return;
      const b = this.win.getContentBounds();
      const w = Math.min(Math.max(pop.w, 40), 800, b.width - 16), h = Math.min(Math.max(pop.h, 30), 600, b.height - 60);
      const a = pop.anchor;
      const x = Math.max(8, Math.min(Math.round(a.x + (a.width || 0) - w), b.width - w - 8));
      const y = Math.round(a.y + (a.height || 0) + 6);
      view.setBounds({ x, y, width: w, height: h });
    };
    pop.place = place;
    const wc = view.webContents;
    wc.on('preferred-size-changed', (_e, size) => { pop.w = size.width; pop.h = size.height; place(); });
    wc.setWindowOpenHandler(({ url: u }) => { this.open({ url: u, profile: this.lastHumanProfile() }); return { action: 'deny' }; });
    wc.on('destroyed', () => { if (this.extPopup === pop) this.closeExtPopup(); });
    wc.on('before-input-event', (e, input) => { if (input.type === 'keyDown' && input.key === 'Escape') { e.preventDefault(); this.closeExtPopup(); } });
    // The toolbar's clear backdrop covers the page while the pop-up is open, so a click anywhere else closes it.
    this.uiCommand('overlay', true);
    this.ui.webContents.send('extPopup', true);
    this.win.contentView.addChildView(view);              // above the toolbar backdrop
    place();
    wc.loadURL(url).then(() => wc.focus()).catch((e) => log(`extension pop-up didn't load: ${e.message}`));
  }

  // ---- Muse in Wyatt's own browser ----------------------------------------------------------------
  // "Connect Muse": Wyatt's browser answers Muse's browser tools (same local port and token as Muse's own copy, which
  // pauses meanwhile). Muse only gets his own "Bilby" profile: separate sign-ins, his tabs in the Bilby swell, Wyatt's
  // tabs, passwords and history are refused by the API. Approvals still pop up here; Pause Muse stops him.
  museProfile() {
    if (!this.profile('bilby')) { this.profiles().push({ id: 'bilby', name: 'Bilby (Muse)', color: '#C78BFF' }); this.saveProfiles(); }
    return 'bilby';
  }
  museTabId() {
    let best = null;
    for (const t of this.tabs.values()) if (t.profile === 'bilby' && (!best || (t.lastUsed || 0) > (best.lastUsed || 0))) best = t;
    return best ? best.id : null;
  }
  // Muse's tab has to be on screen to work: next to Wyatt's tab (split view), never replacing it.
  museShow(t) {
    if (!t || this.visibleTabs().includes(t)) return;
    const a = this.tabs.get(this.active);
    if (!a || a.profile === 'bilby') { this.showTab(t); return; }
    this.split = { a: a.id, b: t.id, ratio: (this.split && this.split.ratio) || 0.55 };
    this.showTab(a);
  }
  museServiceCtl(action) {
    if (MAC || WIN) return Promise.resolve(true);         // no Muse desk service on a Mac or Windows PC
    return new Promise((resolve) => execFile('systemctl', ['--user', action, 'bilby-browser.service'], { timeout: 15000 }, (err) => resolve(!err)));
  }
  async museConnect() {
    if (!MINE || this.museApi) return;
    this.museState = { connecting: true };
    this.paintUi();
    const link = config.museLink();
    if (!link.token) { this.museState = { error: "Muse's browser link isn't set up on this computer yet (Bilby OS hasn't started his browser once)." }; this.paintUi(); return; }
    await this.museServiceCtl('stop');                       // Muse's own copy steps aside while he uses this one
    await new Promise((r) => setTimeout(r, 800));
    try {
      this.museApi = await startApi(this, { version: VERSION, headless: false, token: link.token, port: link.port });
      this.museProfile();
      this.tide.muse = true; this.save();
      this.museState = { connected: true };
      this.setControl('agent');
      log(`Muse connected: API on 127.0.0.1:${link.port} (Bilby profile only)`);
    } catch (e) {
      this.museState = { error: `Couldn't open Muse's link (${e.code || e.message}).` };
      await this.museServiceCtl('start');
    }
    this.paintUi();
  }
  async museDisconnect() {
    if (this.museApi) { try { this.museApi.server.close(); } catch (_) { /* closed */ } this.museApi = null; }
    for (const ws of (this.listeners || [])) { try { ws.close(); } catch (_) { /* gone */ } }
    this.tide.muse = false; this.save();
    this.museState = {};
    this.setControl('human');
    await this.museServiceCtl('start');                      // his own copy comes back
    log('Muse disconnected');
    this.paintUi();
  }

  // ---- docked web apps under the shore: Google Messages, Slack (Wyatt's copy only; Muse never sees them) -----
  initDock(id) {
    const APPS = {
      messages: { name: 'Messages', url: process.env.BILBY_MESSAGES_URL || 'https://messages.google.com/web/conversations' },
      slack: { name: 'Slack', url: process.env.BILBY_SLACK_URL || 'https://app.slack.com/client', mobile: true },
      // Muse (muse.ai): each Muse account Wyatt signs in to lives in its own storage, so he can switch, add or sign out.
      muse: { name: 'Muse', url: process.env.BILBY_MUSE_URL || 'https://muse.ai/', own: true },
    };
    const custom = this.dockList().find((a) => a.id === id);
    if (!custom) return null;                                   // removed from the dock
    const cfg = APPS[id] || { name: custom.name, url: custom.url };
    this.docks = this.docks || new Map();
    if (!MINE || !cfg || this.docks.has(id) || !this.win) return this.docks.get(id);
    const profile = this.settings().defaultProfile;
    this.prepareSession(profile);
    let ses = session.fromPartition(partition(profile));
    if (cfg.own) {
      ses = session.fromPartition(`persist:muse-${this.museAccount().id}`);
      ses.setUserAgent(this.userAgent);
      // Muse may use the mic (voice) or show notifications; nothing else is granted.
      const ok = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen']);
      ses.setPermissionRequestHandler((_wc, perm, cb) => cb(ok.has(perm)));
      ses.setPermissionCheckHandler((_wc, perm) => ok.has(perm));
    }
    const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    view.setBackgroundColor('#ffffff');
    const wc = view.webContents;
    wc.setUserAgent(this.userAgent);
    this.chromeLike(wc, profile);
    const dock = { id, name: cfg.name, view, unread: 0, dot: false, items: [], loaded: false, mobile: false };
    const pref = (this.tide.dockMobile || {})[id];
    if (pref != null ? pref : cfg.mobile) this.setDockMobile(dock, true, false);
    this.docks.set(id, dock);
    // The app shows a notification for each new message. Inside this one page we catch those (sender + preview) for the
    // rail instead of a desktop pop-up, and keep the page's own click handler so a click opens that conversation.
    const SHIM = `(() => { if (window.__bilbyMsg) return; window.__bilbyMsg = {}; let n = 0;
      class N { constructor(title, o = {}) { this.id = ++n; this.title = String(title || ''); this.body = String(o.body || ''); this.tag = o.tag || '';
          this._l = []; window.__bilbyMsg[this.id] = this;
          console.debug('__bilby_msg__' + JSON.stringify({ id: this.id, title: this.title, body: this.body, tag: this.tag })); }
        addEventListener(t, f) { if (t === 'click') this._l.push(f); } removeEventListener() {} close() {}
        static get permission() { return 'granted'; } static requestPermission(cb) { if (cb) cb('granted'); return Promise.resolve('granted'); } }
      window.Notification = N;
      try { ServiceWorkerRegistration.prototype.showNotification = function (t, o) { new N(t, o); return Promise.resolve(); }; } catch (_) {}
      window.__bilbyMsgOpen = (id) => { const x = window.__bilbyMsg[id]; if (!x) return false; const ev = { target: x, currentTarget: x, preventDefault() {} };
        try { window.focus(); } catch (_) {}
        try { if (x.onclick) x.onclick(ev); } catch (_) {} for (const f of x._l) { try { f(ev); } catch (_) {} } return true; };
    })();`;
    wc.on('dom-ready', () => { wc.executeJavaScript(SHIM).catch(() => {}); dock.loaded = true; this.paintUi(); });
    wc.on('console-message', (e) => {
      const msg = String((e && e.message) || '');
      if (!msg.startsWith('__bilby_msg__')) return;
      try {
        const it = JSON.parse(msg.slice(13));
        it.time = Date.now(); it.seen = !!(this.sidePanel && this.sidePanel.app === id);
        dock.items = [it, ...dock.items.filter((x) => !(x.tag && x.tag === it.tag))].slice(0, 6);
        this.paintUi();
      } catch (_) { /* not ours */ }
    });
    // Unread: "(3) …" in the title, or Slack's "*" / "!" mark in front of it.
    wc.on('page-title-updated', (_e, title) => {
      const m = /\((\d+)\)/.exec(title || '');
      dock.unread = m ? Number(m[1]) : 0; dock.dot = !m && /^\s*[*!]/.test(title || '');
      this.paintUi();
    });
    // Muse's sign-in pop-ups stay real pop-ups in Muse's own storage (so the sign-in lands in that Muse account).
    wc.setWindowOpenHandler(({ url: u }) => {
      if (cfg.own) return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, autoHideMenuBar: true, title: 'Sign in to Muse' } };
      this.open({ url: u, profile }); return { action: 'deny' };
    });
    wc.loadURL(cfg.url).catch((e) => log(`${cfg.name} didn't load: ${e.message}`));
    return dock;
  }

  // The name of the person using this browser (home page greeting etc.): set by them, else their computer's name for them.
  userName() {
    if (this.tide.userName) return this.tide.userName;
    let full = '';
    try { if (WIN) throw new Error('no getent'); full = require('child_process').execFileSync(MAC ? 'id' : 'getent', MAC ? ['-F'] : ['passwd', require('os').userInfo().username], { timeout: 2000 }).toString().trim(); } catch (_) { /* none */ }
    if (!MAC) full = (full.split(':')[4] || '').split(',')[0];
    const first = (full.trim().split(/\s+/)[0] || require('os').userInfo().username || 'there');
    return first.charAt(0).toUpperCase() + first.slice(1);
  }
  setUserName(n) { this.tide.userName = String(n || '').trim().slice(0, 40) || null; this.save(); this.paintUi(); }

  // ---- updates: is there a newer Bilby Browser on GitHub? ----
  async checkUpdate(manual) {
    if (!MINE) return;
    const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number);
      for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
    try {
      const r = await net.fetch(process.env.BILBY_UPDATE_API || `https://api.github.com/repos/${RELEASES}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': `BilbyBrowser/${VERSION}` } });
      if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
      const rel = await r.json();
      const latest = String(rel.tag_name || '').replace(/^v/, '');
      if (!latest || !newer(latest, VERSION)) { this.update = { current: true, checked: Date.now() }; if (manual) this.notice(`You're up to date (${VERSION}).`); this.paintUi(); return; }
      // The file for this computer. (The full Linux desk package isn't published, so that one gets the release page.)
      const desk = process.platform === 'linux' && fs.existsSync('/usr/lib/bilby-browser/bilby-service.py');
      const want = MAC ? /mac-arm64\.zip$/ : WIN ? /windows-x64\.zip$/ : desk ? /bilby-browser-desktop_.*_amd64\.deb$/
        : new RegExp(`chromebook_.*_${process.arch === 'arm64' ? 'arm64' : 'amd64'}\\.deb$`);
      const asset = want && (rel.assets || []).find((a) => want.test(a.name));
      this.update = { version: latest, url: asset ? asset.browser_download_url : rel.html_url, page: rel.html_url, file: asset ? asset.name : null,
        size: asset ? asset.size : 0, digest: asset && asset.digest ? String(asset.digest) : null };
      log(`update available: ${latest} (this is ${VERSION})`);
      this.paintUi();
    } catch (e) {
      log(`update check: ${e.message}`);
      if (manual) this.notice("Couldn't check for updates right now.");
    }
  }
  // One click: download the new version, check it, put it in place, restart.
  async installUpdate() {
    const u = this.update;
    if (!u || !u.file || u.stage === 'downloading' || u.stage === 'installing') return;
    const set = (k) => { Object.assign(u, k); this.paintUi(); };
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bilby-update-'));
    const file = path.join(dir, u.file);
    try {
      if (!/^https:\/\/github\.com\//.test(u.url) && !process.env.BILBY_UPDATE_API) throw new Error('unexpected download address');
      set({ stage: 'downloading', progress: 0, error: null });
      const r = await net.fetch(u.url, { headers: { 'User-Agent': `BilbyBrowser/${VERSION}` } });
      if (!r.ok || !r.body) throw new Error(`download failed (${r.status})`);
      const out = fs.createWriteStream(file);
      const hash = require('crypto').createHash('sha256');
      let got = 0, last = 0;
      for await (const chunk of r.body) {
        const b = Buffer.from(chunk); hash.update(b); got += b.length;
        if (!out.write(b)) await new Promise((res) => out.once('drain', res));
        if (u.size && Date.now() - last > 250) { last = Date.now(); set({ progress: Math.round((got / u.size) * 100) }); }
      }
      await new Promise((res, rej) => out.end((e) => (e ? rej(e) : res())));
      if (u.size && got !== u.size) throw new Error('the download was incomplete');
      if (u.digest && u.digest.startsWith('sha256:') && u.digest.slice(7) !== hash.digest('hex')) throw new Error("the download didn't match GitHub's checksum");
      set({ stage: 'installing', progress: 100 });
      await this.applyUpdate(file, dir);
    } catch (e) {
      log(`update failed: ${e.message}`);
      set({ stage: 'error', error: e.message });
      this.notice(`Update didn't finish: ${e.message}. Click Update to try again.`);
    }
  }

  applyUpdate(file, dir) {
    if (process.env.BILBY_UPDATE_DRYRUN) { log(`update dry run: would install ${file} (${fs.statSync(file).size} bytes)`); return Promise.resolve(); }   // tests
    const { spawn } = require('child_process');
    const detach = (cmd, args) => { const c = spawn(cmd, args, { detached: true, stdio: 'ignore' }); c.unref(); };
    if (process.platform === 'linux') {
      // .deb: admin rights through the desktop's password/fingerprint prompt (pkexec), or sudo on a Chromebook.
      const args = ['apt-get', 'install', '-y', '--allow-downgrades', file];
      const tryRun = (cmd, a) => new Promise((res) => execFile(cmd, a, { timeout: 600000 }, (err, _o, se) => res(err ? (se || err.message) : null)));
      return (async () => {
        let err = fs.existsSync('/usr/bin/pkexec') ? await tryRun('pkexec', args) : 'no pkexec';
        if (err) err = await tryRun('sudo', ['-n', ...args]);
        if (err) throw new Error(/dismissed|Not authorized|126|127/.test(err) ? 'the install was cancelled' : 'installing needs your password (run the update from a terminal)');
        log('update installed, restarting');
        app.relaunch(); app.exit(0);
      })();
    }
    if (MAC) {
      // Replace this .app with the new one once Bilby has closed, re-sign it for this Mac, open it again.
      const bundle = process.execPath.replace(/\/Contents\/MacOS\/[^/]+$/, '');
      const sh = path.join(dir, 'apply.sh');
      fs.writeFileSync(sh, `#!/bin/sh
while kill -0 ${process.pid} 2>/dev/null; do sleep 0.5; done
cd "${dir}" && /usr/bin/ditto -xk "${file}" new || exit 1
rm -rf "${bundle}.old" && mv "${bundle}" "${bundle}.old" && mv "new/Bilby Browser.app" "${bundle}" || { mv "${bundle}.old" "${bundle}"; exit 1; }
/usr/bin/xattr -cr "${bundle}"; /usr/bin/codesign --force --deep -s - "${bundle}" >/dev/null 2>&1
rm -rf "${bundle}.old"; /usr/bin/open "${bundle}"
`, { mode: 0o755 });
      detach('/bin/sh', [sh]); app.quit(); return Promise.resolve();
    }
    if (WIN) {
      // Unzip next to the old folder, swap the files in once Bilby has closed, start it again.
      const home = path.dirname(process.execPath);
      const ps = path.join(dir, 'apply.ps1');
      fs.writeFileSync(ps, `$ErrorActionPreference = 'Stop'
Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue
Expand-Archive -LiteralPath '${file.replace(/'/g, "''")}' -DestinationPath '${path.join(dir, 'new').replace(/'/g, "''")}' -Force
robocopy '${path.join(dir, 'new', 'Bilby Browser').replace(/'/g, "''")}' '${home.replace(/'/g, "''")}' /MIR /NFL /NDL /NJH /NJS | Out-Null
Start-Process -FilePath '${path.join(home, 'Bilby Browser.exe').replace(/'/g, "''")}'
`);
      detach('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ps]); app.quit(); return Promise.resolve();
    }
    return Promise.reject(new Error('updates on this system are manual'));
  }

  notice(text) { if (this.ui) this.ui.webContents.send('notice', text); }

  // ---- the dock (under the shore): which web apps are in it ----
  dockList() {
    if (!Array.isArray(this.tide.dockApps)) this.tide.dockApps = [{ id: 'muse' }, { id: 'messages' }, { id: 'slack' }];
    const NAMES = { muse: 'Muse', messages: 'Messages', slack: 'Slack' };
    return this.tide.dockApps.map((a) => ({ ...a, name: a.name || NAMES[a.id] || a.id }));
  }
  dockAdd(arg) {
    let url = String((arg && arg.url) || '').trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    let host = '';
    try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) return; host = u.hostname.replace(/^www\./, ''); } catch (_) { return; }
    const name = String((arg && arg.name) || '').trim().slice(0, 30) || host.split('.')[0].replace(/^./, (c) => c.toUpperCase());
    this.dockList();
    // The built-in ones come back as themselves (Muse keeps its accounts, Messages/Slack their extras).
    const builtIn = { 'muse.ai': 'muse', 'messages.google.com': 'messages', 'app.slack.com': 'slack', 'slack.com': 'slack' }[host];
    if (builtIn && !this.tide.dockApps.some((x) => x.id === builtIn)) { this.tide.dockApps.push({ id: builtIn }); this.save(); this.openDock(builtIn, true); return; }
    const id = 'app-' + Date.now().toString(36);
    this.tide.dockApps.push({ id, name, url });
    this.save();
    this.openDock(id, true);
  }
  dockRemove(id) {
    const d = this.docks && this.docks.get(id);
    if (d) {
      if (this.sidePanel && this.sidePanel.app === id) this.closeSidePanel(true);
      try { d.view.webContents.close(); } catch (_) { /* gone */ }
      this.docks.delete(id);
    }
    this.dockList();
    this.tide.dockApps = this.tide.dockApps.filter((a) => a.id !== id);
    this.save(); this.paintUi();
  }

  // ---- Muse accounts (the docked Muse): switch, add, sign out ----
  museAccount() {
    const t = this.tide;
    if (!Array.isArray(t.museAccounts) || !t.museAccounts.length) { t.museAccounts = [{ id: 'a1', label: 'Muse' }]; t.museActive = 'a1'; this.save(); }
    return t.museAccounts.find((a) => a.id === t.museActive) || t.museAccounts[0];
  }
  museReload(open) {
    const d = this.docks && this.docks.get('muse');
    if (d) {
      if (this.sidePanel && this.sidePanel.app === 'muse') this.closeSidePanel(true);
      try { d.view.webContents.close(); } catch (_) { /* gone */ }
      this.docks.delete('muse');
    }
    if (open) this.openDock('muse', true); else this.paintUi();
  }
  museAccountOp(arg) {
    if (!arg) return;
    const t = this.tide; this.museAccount();
    if (arg.op === 'switch' && t.museAccounts.some((a) => a.id === arg.id)) { t.museActive = arg.id; this.save(); this.museReload(true); }
    else if (arg.op === 'add') {
      const id = 'a' + Date.now().toString(36);
      t.museAccounts.push({ id, label: `Muse ${t.museAccounts.length + 1}` }); t.museActive = id; this.save(); this.museReload(true);
    } else if (arg.op === 'rename') { const a = this.museAccount(); a.label = String(arg.label || a.label).slice(0, 40); this.save(); this.paintUi(); }
    else if (arg.op === 'signout') {
      // Sign out = forget everything that Muse account stored on this computer (cookies, logins, cache).
      const a = this.museAccount();
      const ses = session.fromPartition(`persist:muse-${a.id}`);
      Promise.all([ses.clearStorageData(), ses.clearCache(), ses.clearAuthCache()]).catch(() => {}).then(() => {
        t.museAccounts = t.museAccounts.filter((x) => x.id !== a.id);
        if (!t.museAccounts.length) t.museAccounts = [{ id: 'a' + Date.now().toString(36), label: 'Muse' }];
        t.museActive = t.museAccounts[0].id; this.save();
        log(`signed out of a Muse account; ${t.museAccounts.length} left`);
        this.museReload(true);
      });
    }
  }

  // A docked app in the narrow panel can use the site's phone layout: phone user agent, touch, phone-sized screen hints.
  setDockMobile(dock, on, reload) {
    const wc = dock.view.webContents;
    const major = process.versions.chrome.split('.')[0];
    const ua = on ? `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36` : this.userAgent;
    const meta = on ? { ...this.uaMetadata, platform: 'Android', platformVersion: '14.0.0', architecture: '', model: 'Pixel 8', mobile: true, bitness: '' } : this.uaMetadata;
    const cdp = (m, p) => wc.debugger.sendCommand(m, p).catch(() => {});
    try { if (!wc.debugger.isAttached()) wc.debugger.attach('1.3'); } catch (_) { /* already */ }
    wc.setUserAgent(ua);
    cdp('Emulation.setUserAgentOverride', { userAgent: ua, userAgentMetadata: meta });
    cdp('Emulation.setTouchEmulationEnabled', { enabled: on, maxTouchPoints: on ? 5 : 0 });
    dock.mobile = on;
    this.tide.dockMobile = { ...(this.tide.dockMobile || {}), [dock.id]: on };
    this.save();
    if (reload) wc.reload();
  }

  openDock(id, force, itemId) {
    const dock = this.initDock(id);
    if (!dock || !this.win) return;
    const isOpen = this.sidePanel && this.sidePanel.app === id;
    if (isOpen && !force) { this.closeSidePanel(); return; }
    if (!isOpen) {
      this.closeSidePanel(true); this.closeExtPopup();
      this.sidePanel = { app: id, name: dock.name, view: dock.view };
      this.win.contentView.addChildView(dock.view);
      this.stack(); this.layout();
    }
    for (const it of dock.items) it.seen = true;
    if (itemId != null) dock.view.webContents.executeJavaScript(`window.__bilbyMsgOpen && window.__bilbyMsgOpen(${Number(itemId)})`).catch(() => {});
    dock.view.webContents.focus();
    this.paintUi();
  }

  // ---- extension side panel (Chrome's right-hand panel) ----------------------------------------
  sidePanelPath(ses, extensionId) {
    const over = (this.sidePanelPaths || {})[extensionId];
    if (over) return over;
    const e = ses.extensions.getExtension(extensionId);
    const sp = e && e.manifest && e.manifest.side_panel;
    return sp && sp.default_path ? sp.default_path : null;
  }

  toggleSidePanel(ses, extensionId, page, forceOpen = false) {
    const open = this.sidePanel;
    if (open && open.extensionId === extensionId && !forceOpen) { this.closeSidePanel(); return; }
    if (open && open.extensionId === extensionId && forceOpen) return;
    this.closeSidePanel(true);
    this.closeExtPopup();
    const e = ses.extensions.getExtension(extensionId);
    if (!e || !this.win) return;
    const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    view.setBackgroundColor('#ffffff');
    const wc = view.webContents;
    wc.setWindowOpenHandler(({ url: u }) => { this.open({ url: u, profile: this.lastHumanProfile() }); return { action: 'deny' }; });
    wc.on('destroyed', () => { if (this.sidePanel && this.sidePanel.view === view) { this.sidePanel = null; this.layout(); this.paintUi(); } });
    this.chromeLike(wc);
    this.sidePanel = { extensionId, name: e.name, view };
    this.win.contentView.addChildView(view);
    this.raiseUi();
    this.layout();
    this.paintUi();
    wc.loadURL(`chrome-extension://${extensionId}/${String(page).replace(/^\//, '')}`).catch((err) => log(`side panel didn't load: ${err.message}`));
  }

  closeSidePanel(quiet) {
    const sp = this.sidePanel;
    if (!sp) return;
    this.sidePanel = null;
    try { this.win && this.win.contentView.removeChildView(sp.view); } catch (_) { /* gone */ }
    // A docked web app (Messages) keeps running when its panel closes, so new texts still show in the rail.
    if (!sp.app) { try { if (!sp.view.webContents.isDestroyed()) sp.view.webContents.close(); } catch (_) { /* gone */ } }
    if (!quiet) { this.layout(); this.paintUi(); }
  }

  // chrome.sidePanel.open()/setOptions() from an extension page (see ext-sidepanel-preload.js)
  sidePanelMessage(e, cmd, arg) {
    const u = (e.senderFrame && e.senderFrame.url) || '';
    const m = /^chrome-extension:\/\/([a-p]{32})\//.exec(u);
    if (!m || !this.ext) return;
    const id = m[1];
    const rec = [...this.ext.values()].find((r) => r.ses === e.sender.session);
    if (!rec || !rec.ses.extensions.getExtension(id)) return;
    if (cmd === 'setOptions' && arg && typeof arg.path === 'string') {
      this.sidePanelPaths = this.sidePanelPaths || {};
      this.sidePanelPaths[id] = arg.path;
    } else if (cmd === 'open') {
      const page = (arg && typeof arg.path === 'string' && arg.path) || this.sidePanelPath(rec.ses, id);
      if (page) this.toggleSidePanel(rec.ses, id, page, true);
    }
  }

  closeExtPopup() {
    const pop = this.extPopup;
    if (!pop) return;
    this.extPopup = null;
    try { this.win && this.win.contentView.removeChildView(pop.view); } catch (_) { /* gone */ }
    try { if (!pop.view.webContents.isDestroyed()) pop.view.webContents.close(); } catch (_) { /* gone */ }
    if (this.ui && !this.ui.webContents.isDestroyed()) { this.ui.webContents.send('extPopup', false); this.uiCommand('overlay', false); }
  }

  tabCreated(tab) {
    const rec = this.ext && this.ext.get(tab.profile);
    tab.extensible = !!rec;
    if (rec && this.win) { try { rec.extensions.addTab(tab.wc, this.win); } catch (e) { log(`extensions: ${e.message}`); } }
  }

  extRec(sender) {
    const t = sender && this.tabByWc(sender);
    return this.ext && this.ext.get(t ? t.profile : this.settings().defaultProfile);
  }

  extensionList(sender) {
    const rec = this.extRec(sender);
    if (!rec) return { available: false, mine: MINE };
    const t = this.tabByWc(sender);
    const prof = t ? t.profile : this.settings().defaultProfile;
    const dir = this.extensionsDir(prof);
    const list = rec.ses.extensions.getAllExtensions().map((e) => {
      const m = e.manifest || {};
      const icons = m.icons || {};
      const best = Object.keys(icons).map(Number).sort((a, b) => b - a)[0];
      return { id: e.id, name: e.name, version: e.version, description: m.description || '',
        icon: best ? iconData(path.join(e.path, icons[best])) : '', fromStore: e.path.startsWith(dir) };
    });
    return { available: true, profile: (this.profile(prof) || {}).name || '', profiles: this.profiles().length, extensions: list };
  }

  async removeExtension(sender, id) {
    const rec = this.extRec(sender);
    if (!rec || !/^[a-p]{32}$/.test(id)) throw new Error('not an extension id');
    const e = rec.ses.extensions.getExtension(id);
    if (!e) return false;
    const r = await dialog.showMessageBox(this.win, { type: 'question', buttons: ['Remove', 'Cancel'], defaultId: 1, cancelId: 1,
      title: 'Remove extension', message: `Remove "${e.name}"?` });
    if (r.response !== 0) return false;
    await rec.uninstall(id);
    this.paintUi();
    return true;
  }

  // Right-click menu on pages.
  contextMenu(tab, p) {
    const wc = tab.wc;
    const items = [];
    const searchName = engine(this.settings().searchEngine).name;
    if (p.linkURL) {
      items.push({ label: 'Open link in new tab', click: () => this.uiCommand('openbg', p.linkURL) },
        { label: 'Open link in private tab', click: () => this.open({ url: p.linkURL, profile: PRIVATE }) },
        { label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
    }
    if (p.mediaType === 'image' && p.srcURL) {
      items.push({ label: 'Open image in new tab', click: () => this.uiCommand('openbg', p.srcURL) },
        { label: 'Copy image', click: () => wc.copyImageAt(p.x, p.y) },
        { label: 'Save image…', click: () => wc.downloadURL(p.srcURL) }, { type: 'separator' });
    }
    if (p.isEditable) {
      items.push({ role: 'undo', label: 'Undo' }, { type: 'separator' }, { role: 'cut', label: 'Cut' }, { role: 'copy', label: 'Copy' },
        { role: 'paste', label: 'Paste' }, { role: 'selectAll', label: 'Select all' }, { type: 'separator' });
    } else if (p.selectionText) {
      const sel = p.selectionText.trim().slice(0, 60);
      items.push({ role: 'copy', label: 'Copy' }, { label: `Search ${searchName} for "${sel}${p.selectionText.length > 60 ? '…' : ''}"`, click: () => this.uiCommand('openbg', p.selectionText) }, { type: 'separator' });
    }
    if (!p.linkURL && !p.isEditable && !p.selectionText) {
      items.push({ label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => this.uiCommand('back') },
        { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => this.uiCommand('forward') },
        { label: 'Reload', click: () => this.uiCommand('reload') }, { type: 'separator' },
        { label: this.store.isBookmarked(wc.getURL()) ? 'Remove bookmark' : 'Bookmark this page', click: () => this.uiCommand('bookmark') },
        { type: 'separator' });
    }
    if (tab.extensible) {
      try { const ext = this.ext.get(tab.profile).extensions.getContextMenuItems(wc, p); if (ext.length) items.push(...ext, { type: 'separator' }); } catch (_) { /* none */ }
    }
    items.push({ label: 'Inspect', click: () => { wc.openDevTools({ mode: 'detach' }); wc.inspectElement(p.x, p.y); } });
    Menu.buildFromTemplate(items).popup({ window: this.win });
  }
}

// Older settings files say true/false.
function barMode(v) { return v === true ? 'always' : v === false ? 'never' : ['always', 'newtab', 'never'].includes(v) ? v : 'newtab'; }
function partition(profile) { return profile === PRIVATE ? 'bilby-private' : `persist:${profile}`; }
// ListAccounts answers ["gaia.l.a.r", [["gaia.l.a", 1, "Name", "email", "photo URL", 1, …], …]].
function parseGoogleAccounts(text) {
  try {
    const j = JSON.parse(text);
    const rows = Array.isArray(j) && Array.isArray(j[1]) ? j[1] : [];
    return rows.filter(Array.isArray).map((r) => ({
      name: typeof r[2] === 'string' ? r[2] : '',
      email: r.find((x) => typeof x === 'string' && /^[^\s@]+@[^\s@]+$/.test(x)) || '',
      photo: r.find((x) => typeof x === 'string' && /^https:\/\/lh\d\.googleusercontent\.com\//.test(x)) || '',
    })).filter((a) => a.email).slice(0, 6);
  } catch (_) { return []; }
}
// "https://meet.google.com/" and "https://meet.google.com" are the same site (Electron passes both forms).
function normOrigin(u) { try { const o = new URL(u).origin; return o === 'null' ? '' : o; } catch (_) { return ''; } }
function iconData(f) {
  try { const img = nativeImage.createFromPath(f); return img.isEmpty() ? '' : img.resize({ width: 48 }).toDataURL(); } catch (_) { return ''; }
}
function hostOf(u) { try { return new URL(u).hostname; } catch (_) { return ''; } }
function keyName(input) {
  let k = input.key || '';
  if (k === ' ') k = 'space';
  k = k.toLowerCase();
  return [(input.control || (MAC && input.meta)) && 'ctrl', input.alt && 'alt', input.shift && 'shift', k].filter(Boolean).join('+');   // Mac: ⌘ works as Ctrl
}
function parseKey(s) { return s.replace(/\+ $/, '+space').toLowerCase(); }

// ---- start -------------------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) { log('already running'); app.exit(0); }

app.whenReady().then(async () => {
  config.mkdirs();
  // Mac apps need a menu for ⌘C/⌘V/⌘Q to work; tabs, windows etc. stay on Bilby's own shortcuts (⌘ = Ctrl).
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([
    { role: 'appMenu' },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle' }, { role: 'selectAll' }] },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'togglefullscreen' }] },
  ]) : null);
  const m = new Manager();
  global.bilby = m;
  await m.blocker.load();
  m.createWindow();
  const n = m.restore();
  if (MINE) {
    log(`ready: your own copy, ${n} tab(s) restored${m.tide.muse ? ', connecting Muse' : ''}`);
    setTimeout(() => { for (const a of m.dockList()) if (a.id !== 'muse') m.initDock(a.id); }, 2500);   // so new messages show
    setTimeout(() => m.checkUpdate(false), 8000); setInterval(() => m.checkUpdate(false), 6 * 3600 * 1000);
    if (m.tide.muse) m.museConnect();
  }
  else {
    const api = await startApi(m, { version: VERSION, headless: HEADLESS });
    log(`ready: API on http://${api.host}:${api.port} (token in ${config.paths.token}), ${n} tab(s) restored, ${HEADLESS ? 'headless' : 'window shown'}`);
  }
  if (process.env.BILBY_BROWSER_DEBUG_SHOT) setTimeout(async () => {   // development: what the toolbar really draws
    const img = await m.ui.webContents.capturePage(); fs.writeFileSync(process.env.BILBY_BROWSER_DEBUG_SHOT, img.toPNG());
    log('toolbar bounds ' + JSON.stringify(m.ui.getBounds()) + ' height ' + m.chromeHeight);
  }, 3500);
  setInterval(() => m.sleepIdle(), 60000);
  setTimeout(() => m.blocker.update().then((r) => r.updated && log(`filter lists updated: ${r.updated}`)).catch(() => {}), 20000);
  setInterval(() => m.blocker.update().catch(() => {}), 6 * 3600 * 1000);
  // Links opened from other apps (if Bilby Browser is the default browser) open in a tab; that's Wyatt taking over.
  const openLinks = (args) => {
    const urls = args.filter((a) => /^https?:\/\//i.test(a));
    for (const u of urls) { if (!MINE) m.setControl('human'); m.open({ url: u }); }
    if (args.includes('--private')) { m.open({ url: 'bilby://newtab', profile: PRIVATE }); return urls.length + 1; }
    return urls.length;
  };
  openLinks(argv);
  app.on('second-instance', (_e, args) => {
    // Clicking the app icon again while it's open gives Wyatt a fresh tab, like Chrome's new window.
    if (!openLinks(args.slice(1)) && MINE) m.open({ url: 'bilby://newtab' });
    if (m.win && !HEADLESS) { if (m.win.isMinimized()) m.win.restore(); m.win.show(); m.win.focus(); }
  });
});
app.on('window-all-closed', () => app.quit());
