'use strict';
// Bilby Browser main process: window, tabs, profiles, persistence, downloads, permissions, control API.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, BaseWindow, WebContentsView, session, ipcMain, Menu } = require('electron');
const config = require('./config');
const { Tab } = require('./tab');
const { Blocker } = require('./blocker');
const { Approvals } = require('./approve');
const { startApi } = require('./api');
const { normalizeUrl, sanitizeProfile } = require('./util');

const VERSION = require('../package.json').version;
const argv = process.argv.slice(1);
// Headless = the same window, shown on an invisible X display (the launcher starts Xvfb for it), so pages
// render, take input and screenshot exactly as when Wyatt watches. Chromium skips work for hidden windows.
const HEADLESS = argv.includes('--headless') || process.env.BILBY_BROWSER_HEADLESS === '1';
const UI_HEIGHT = 64;

if (argv.includes('--no-gpu') || process.env.BILBY_BROWSER_NO_GPU === '1') app.disableHardwareAcceleration();
if (process.env.BILBY_BROWSER_TEST_RESOLVE) {                     // tests only: map made-up hostnames to the local fixture server
  app.commandLine.appendSwitch('host-resolver-rules', process.env.BILBY_BROWSER_TEST_RESOLVE);
}
// No phone-home: no component updates, no background networking, no crash uploads, no field trials.
for (const s of ['disable-background-networking', 'disable-component-update', 'disable-domain-reliability',
  'disable-breakpad', 'no-pings', 'disable-sync', 'metrics-recording-only']) app.commandLine.appendSwitch(s);
app.commandLine.appendSwitch('disable-features', 'AutofillServerCommunication,OptimizationHints,MediaRouter,Translate,InterestFeedContentSuggestions,PasswordManagerOnboarding');
app.setName('Bilby Browser');
app.setPath('userData', config.paths.data);

function log(msg) { process.stdout.write(`[bilby-browser] ${msg}\n`); }

class Manager {
  constructor() {
    this.tabs = new Map();
    this.order = [];
    this.active = null;
    this.nextId = 1;
    this.control = 'agent';            // "agent" | "human"
    this.waitingFor = null;            // why the strip says "Waiting for you"
    this.listeners = new Set();        // WebSocket clients for events
    this.downloads = [];
    this.newTabs = [];                 // tabs opened by pages since the last result
    this.permissionGrants = new Map(); // "origin|permission" -> true/false (this session)
    this.blocker = new Blocker(log);
    const WAIT = { money: 'OK to spend money?', destructive: 'OK to delete?', downloads: 'OK to download?', permissions: 'site permission', vault: 'OK to sign in?', evalMainWorld: 'OK to run code?' };
    this.approvals = new Approvals(() => this.win, (p) => { this.waitingFor = p ? (WAIT[p.kind] || p.kind) : null; this.paintUi(); this.event('approval', p); });
    this.sessionsReady = new Set();
    const chromeVer = process.versions.chrome;
    this.userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer.split('.')[0]}.0.0.0 Safari/537.36`;
  }

  settings() { return config.settings(); }
  log(m) { log(m); }

  seed(profile) {
    const day = new Date().toISOString().slice(0, 10);
    return crypto.createHash('sha256').update(`${profile}|${day}|${config.token()}`).digest().readUInt32LE(0);
  }

  event(name, data) {
    const msg = JSON.stringify({ event: name, data });
    for (const ws of this.listeners) { try { ws.send(msg); } catch (_) { /* gone */ } }
  }

  // ---- window and UI strip -----------------------------------------------------------------
  createWindow() {
    this.win = new BaseWindow({ width: 1440, height: 920, show: true, title: 'Bilby Browser', backgroundColor: '#0f1115' });
    this.ui = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'ui/preload.js'), contextIsolation: true, sandbox: true } });
    this.win.contentView.addChildView(this.ui);
    this.ui.webContents.loadFile(path.join(__dirname, 'ui/strip.html'));
    this.ui.webContents.on('did-finish-load', () => this.paintUi());
    this.win.on('resize', () => this.layout());
    this.win.on('closed', () => { this.win = null; app.quit(); });
    ipcMain.on('ui', (e, cmd, arg) => { if (e.sender === this.ui.webContents) this.uiCommand(cmd, arg); });
    this.layout();
  }

  layout() {
    if (!this.win) return;
    const b = this.win.getContentBounds();
    this.ui.setBounds({ x: 0, y: 0, width: b.width, height: UI_HEIGHT });
    const t = this.tabs.get(this.active);
    if (t && !t.sleeping) t.view.setBounds({ x: 0, y: UI_HEIGHT, width: b.width, height: Math.max(100, b.height - UI_HEIGHT) });
  }

  showTab(tab) {
    for (const t of this.tabs.values()) if (t !== tab && !t.sleeping) this.detachView(t);
    if (tab.sleeping) tab.wake();
    this.win.contentView.addChildView(tab.view);
    this.active = tab.id;
    tab.lastUsed = Date.now();
    this.layout();
    this.paintUi();
  }

  detachView(tab) {
    try { if (this.win) this.win.contentView.removeChildView(tab.view); } catch (_) { /* not attached */ }
  }

  paintUi() {
    if (!this.ui || this.ui.webContents.isDestroyed()) return;
    const tabs = this.order.map((id) => this.tabs.get(id)).filter(Boolean).map((t) => ({
      id: t.id, title: t.lastTitle || t.lastUrl, url: t.lastUrl, sleeping: t.sleeping, profile: t.profile }));
    const a = this.tabs.get(this.active);
    let waiting = this.waitingFor;
    if (!waiting && a && a.passkey) waiting = 'passkey sign-in';
    this.ui.webContents.send('state', { tabs, active: this.active, control: this.control, waiting,
      url: a ? (a.sleeping ? a.lastUrl : a.wc.getURL()) : '', blocked: a && !a.sleeping ? this.blocker.counts(a.wc.id).total : 0 });
  }

  uiCommand(cmd, arg) {
    const t = this.tabs.get(this.active);
    if (cmd === 'takeover') this.setControl('human');
    else if (cmd === 'handback') this.setControl('agent');
    else if (cmd === 'switch') { const x = this.tabs.get(Number(arg)); if (x) this.showTab(x); }
    else if (this.control !== 'human') return;                  // the rest only while Wyatt has control
    else if (cmd === 'back' && t && t.wc.navigationHistory.canGoBack()) t.wc.navigationHistory.goBack();
    else if (cmd === 'forward' && t && t.wc.navigationHistory.canGoForward()) t.wc.navigationHistory.goForward();
    else if (cmd === 'reload' && t) t.wc.reload();
    else if (cmd === 'go' && t) t.wc.loadURL(normalizeUrl(String(arg))).catch(() => {});
    else if (cmd === 'newtab') this.open({ url: 'about:blank' });
    else if (cmd === 'close' && arg) this.close(Number(arg));
  }

  setControl(who) {
    if (this.control === who) return;
    this.control = who;
    if (who === 'human') { const t = this.tabs.get(this.active); if (t && !t.sleeping) t.wc.focus(); }
    this.paintUi();
    this.event('control', { control: who });
    log(`control: ${who}`);
  }
  toggleControl() { this.setControl(this.control === 'agent' ? 'human' : 'agent'); }

  // ---- profiles ----------------------------------------------------------------------------
  prepareSession(profile) {
    if (this.sessionsReady.has(profile)) return;
    this.sessionsReady.add(profile);
    const ses = session.fromPartition(`persist:${profile}`);
    ses.setUserAgent(this.userAgent);
    ses.setSpellCheckerEnabled(false);
    this.blocker.attach(ses);
    ses.setPermissionRequestHandler((wc, permission, cb, details) => this.permission(wc, permission, details).then(cb, () => cb(false)));
    ses.setPermissionCheckHandler((_wc, permission, origin) => {
      if (['fullscreen', 'clipboard-sanitized-write', 'pointerLock'].includes(permission)) return true;
      return this.permissionGrants.get(`${origin}|${permission}`) === true;
    });
    ses.on('will-download', (e, item, wc) => this.download(item, wc, profile));
  }

  async permission(wc, permission, details) {
    if (['fullscreen', 'clipboard-sanitized-write', 'pointerLock'].includes(permission)) return true;
    if (permission === 'notifications') return false;
    let origin = '';
    try { origin = new URL(details.requestingUrl || wc.getURL()).origin; } catch (_) { /* opaque */ }
    const key = `${origin}|${permission}`;
    if (this.permissionGrants.has(key)) return this.permissionGrants.get(key);
    const tab = this.tabByWc(wc);
    if (tab) tab.dialogsSeen.push({ type: 'permission', permission, origin });
    const host = origin.replace(/^https?:\/\//, '');
    const r = await this.approvals.ask('permissions', host, `It wants: ${permission}${details.mediaTypes ? ' (' + details.mediaTypes.join(', ') + ')' : ''}`);
    this.permissionGrants.set(key, r.allowed);
    if (tab) tab.dialogsSeen.push({ type: 'permission_answer', permission, origin, allowed: r.allowed, how: r.how });
    return r.allowed;
  }

  download(item, wc, profile) {
    const dir = path.join(config.paths.downloads, profile);
    fs.mkdirSync(dir, { recursive: true });
    const name = path.basename(item.getFilename()).replace(/[/\\]/g, '_') || 'download';
    let target = path.join(dir, name);
    for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, name.replace(/(\.[^.]*)?$/, ` (${i})$1`));
    item.setSavePath(target);
    item.pause();
    const tab = this.tabByWc(wc);
    const rec = { id: this.downloads.length + 1, tab: tab ? tab.id : null, url: item.getURL(), file: target, name: path.basename(target),
      size: item.getTotalBytes(), state: 'waiting_for_approval', started: Date.now() };
    this.downloads.push(rec);
    if (tab) tab.dialogsSeen.push({ type: 'download', file: rec.name });
    let host = '';
    try { host = new URL(item.getURL()).hostname; } catch (_) { /* data: */ }
    this.approvals.ask('downloads', host, `${rec.name}${rec.size > 0 ? ` (${Math.round(rec.size / 1024)} KB)` : ''}\nSaved to ${dir}`).then((r) => {
      rec.approval = r.how;
      if (!r.allowed) { rec.state = 'denied'; item.cancel(); this.event('download', rec); return; }
      rec.state = 'downloading';
      item.resume();
    });
    item.on('done', (_e, st) => {
      if (rec.state === 'denied') return;
      rec.state = st === 'completed' ? 'completed' : st; rec.size = item.getReceivedBytes(); rec.finished = Date.now();
      this.event('download', rec);
    });
  }

  // ---- tabs --------------------------------------------------------------------------------
  open({ url = 'about:blank', profile, background = false, opener = null, restored = false } = {}) {
    profile = sanitizeProfile(profile || this.settings().defaultProfile);
    this.prepareSession(profile);
    const tab = new Tab(this, { id: this.nextId++, profile, url: normalizeUrl(url), restored });
    tab.opener = opener;
    this.tabs.set(tab.id, tab);
    this.order.push(tab.id);
    if (opener) this.newTabs.push(tab.id);
    if (!background || !this.active) this.showTab(tab); else this.detachView(tab);
    this.save();
    this.event('tab_opened', { tab: tab.id, url, opener });
    return tab;
  }

  close(id) {
    const t = this.tabs.get(id);
    if (!t) return false;
    t.close();
    this.tabs.delete(id);
    this.order = this.order.filter((x) => x !== id);
    if (this.active === id) {
      this.active = null;
      const next = this.tabs.get(this.order[this.order.length - 1]);
      if (next) this.showTab(next); else this.open({});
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

  changed(tab) { this.save(); if (tab.id === this.active) this.paintUi(); }

  // Open tabs survive restarts and crashes.
  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      const tabs = this.order.map((id) => this.tabs.get(id)).filter(Boolean).map((t) => ({
        profile: t.profile, url: t.sleeping ? t.lastUrl : (t.wc.getURL() || t.lastUrl), title: t.lastTitle, active: t.id === this.active }));
      for (const prof of this.sessionsReady) session.fromPartition(`persist:${prof}`).cookies.flushStore().catch(() => {});
      const f = config.paths.session;
      try { fs.writeFileSync(f + '.tmp', JSON.stringify({ saved: Date.now(), tabs }, null, 1)); fs.renameSync(f + '.tmp', f); } catch (_) { /* disk full */ }
    }, 250);
  }

  restore() {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(config.paths.session, 'utf8')); } catch (_) { /* first run */ }
    const list = (saved && saved.tabs || []).filter((t) => t.url && !t.url.startsWith('devtools:'));
    if (!list.length) { this.open({ url: this.settings().startUrl }); return 0; }
    let activeTab = null;
    for (const t of list) {
      const tab = this.open({ url: t.url, profile: t.profile, background: true, restored: true });
      tab.lastTitle = t.title || '';
      if (t.active) activeTab = tab;
    }
    this.showTab(activeTab || this.tabs.get(this.order[0]));
    return list.length;
  }

  // Idle background tabs sleep (page unloaded, URL kept) and wake on the next call.
  sleepIdle() {
    const limit = this.settings().sleepAfterMinutes * 60000;
    for (const t of this.tabs.values()) {
      if (t.id !== this.active && !t.sleeping && Date.now() - t.lastUsed > limit && !t.wc.isCurrentlyAudible()) {
        t.sleep(); log(`tab ${t.id} is sleeping`);
      }
    }
  }
}


// ---- start -------------------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) { log('already running'); app.exit(0); }

app.whenReady().then(async () => {
  config.mkdirs();
  Menu.setApplicationMenu(null);
  const m = new Manager();
  global.bilby = m;
  await m.blocker.load();
  m.createWindow();
  const n = m.restore();
  const api = await startApi(m, { version: VERSION, headless: HEADLESS });
  log(`ready: API on http://${api.host}:${api.port} (token in ${config.paths.token}), ${n} tab(s) restored, ${HEADLESS ? 'headless' : 'window shown'}`);
  setInterval(() => m.sleepIdle(), 60000);
  setTimeout(() => m.blocker.update().then((r) => r.updated && log(`filter lists updated: ${r.updated}`)).catch(() => {}), 20000);
  setInterval(() => m.blocker.update().catch(() => {}), 6 * 3600 * 1000);
  app.on('second-instance', () => { if (m.win && !HEADLESS) { m.win.show(); m.win.focus(); } });
});
app.on('window-all-closed', () => app.quit());

