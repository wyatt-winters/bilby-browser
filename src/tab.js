'use strict';
// One tab = one WebContentsView with the Chrome DevTools Protocol attached.
const fs = require('fs');
const path = require('path');
const { WebContentsView, dialog } = require('electron');

const AGENT_SRC = fs.readFileSync(require.resolve('@mozilla/readability/Readability.js'), 'utf8')
  .replace(/if \(typeof module === "object"\)[\s\S]*$/, '') + '\n' + fs.readFileSync(path.join(__dirname, 'page/agent.js'), 'utf8');
const STEALTH_SRC = fs.readFileSync(path.join(__dirname, 'page/stealth.js'), 'utf8');
const WORLD = 'bilby';
const IGNORE_FOR_IDLE = new Set(['WebSocket', 'EventSource', 'Ping', 'CSPViolationReport', 'Manifest', 'Prefetch']);
const LONG_REQUEST_MS = 5000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, why) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new PageError('page_unavailable', why)), ms))]);

class PageError extends Error {
  constructor(code, message, extra) { super(message || code); this.code = code; this.extra = extra; }
}

class Tab {
  constructor(manager, { id, profile, url, restored, partition }) {
    this.m = manager;
    this.partition = partition || `persist:${profile}`;
    this.favicon = null;
    this.id = id;
    this.profile = profile;
    this.restoredFrom = restored ? url : null;
    this.lastUrl = url || 'about:blank';
    this.lastTitle = '';
    this.lastUsed = Date.now();
    this.sleeping = false;
    this.recovered = false;
    this.consoleLog = [];
    this.netLog = [];
    this.inflight = new Map();
    this.dialog = null;            // open JS dialog waiting for the agent
    this.dialogsSeen = [];         // every dialog since the last result (reported once)
    this.fileChooser = null;
    this.passkey = null;
    this.mouse = { x: 200, y: 200 };
    this.create(url);
  }

  get wc() { return this.view.webContents; }

  create(url) {
    this.view = new WebContentsView({
      webPreferences: { partition: this.partition, preload: path.join(__dirname, 'pages/preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false,
        // Muse's tabs keep running in the background (he works in them unseen); in Wyatt's copy background tabs
        // are throttled like Chrome's, so they don't burn CPU.
        spellcheck: false, backgroundThrottling: !!this.m.mine && this.profile !== 'bilby', safeDialogs: true },
    });
    const wc = this.wc;
    wc.setUserAgent(this.m.userAgent);
    if (this.m.tabCreated) this.m.tabCreated(this);   // extensions learn about the tab
    wc.setWindowOpenHandler(({ url: u }) => { this.m.open({ url: u, profile: this.profile, opener: this.id }); return { action: 'deny' }; });
    wc.on('did-start-navigation', (e) => {
      if (e.isMainFrame && !e.isSameDocument) {
        this.m.blocker.resetPage(wc.id, e.url);
        this.ctxId = null; this.passkey = null; this.fileChooser = null;
        // Google's sign-in refuses Chromium-based apps that aren't Chrome itself ("browser may not be secure") but
        // accepts Firefox, so on accounts.google.com the tab identifies as Firefox, everywhere else as Chrome.
        // In Wyatt's copy the sign-in pages also get a plain page: no debugger attached and none of our page scripts,
        // like a normal browser window (Google treats a debugger-attached page as software automation).
        // The whole Google family keeps one identity, or a session made during sign-in is thrown away on the next page.
        let h = ''; try { h = new URL(e.url).hostname; } catch (_) { /* about: */ }
        const g = this.m.googleHost(h);
        // (also in Muse's Bilby profile: signing him in to Google is a human step, so the page is plain then too)
        const plain = this.m.mine && /^accounts\.google\./.test(h);
        if (g !== !!this.googleUa) {
          this.googleUa = g;
          wc.setUserAgent(g ? this.m.googleUA : this.m.userAgent);
          if (wc.debugger.isAttached()) this.cdp('Emulation.setUserAgentOverride', g ? { userAgent: this.m.googleUA } : { userAgent: this.m.userAgent, userAgentMetadata: this.m.uaMetadata }).catch(() => {});
        }
        if (plain && wc.debugger.isAttached()) { try { wc.debugger.detach(); } catch (_) { /* gone */ } }
        else if (!plain && this.m.mine && !wc.debugger.isAttached()) {
          try { this.attachDebugger(); } catch (err) { this.m.log(`tab ${this.id}: debugger: ${err.message}`); }
        }
      }
    });
    wc.on('did-navigate', (_e, u) => { if (this.pendingUrl && u === 'about:blank') return; this.lastUrl = u; this.favicon = null; this.challenge = false; this.m.changed(this, 'navigated'); });
    wc.on('did-navigate-in-page', (_e, u, isMain) => { if (isMain) { this.lastUrl = u; this.m.changed(this, 'navigated'); } });
    wc.on('page-title-updated', (_e, t) => { this.lastTitle = t; this.m.changed(this, 'title'); });
    wc.on('page-favicon-updated', (_e, icons) => { this.favicon = icons && icons[0] || null; this.m.changed(this, 'title'); });
    wc.on('did-start-loading', () => this.m.paintUi());
    wc.on('did-stop-loading', () => this.m.paintUi());
    wc.on('found-in-page', (_e, r) => { this.m.find = { matches: r.matches, active: r.activeMatchOrdinal }; this.m.paintUi(); });
    wc.on('context-menu', (_e, p) => { if (this.m.control === 'human' || !this.agentInput) this.m.contextMenu(this, p); });
    wc.on('dom-ready', () => this.cosmetics().catch(() => {}));
    wc.on('render-process-gone', (_e, d) => {
      if (d.reason === 'clean-exit') return;
      this.recovered = `the page crashed (${d.reason}) and was reloaded`;
      setTimeout(() => { if (!wc.isDestroyed()) wc.reload(); }, 300);
    });
    wc.on('before-input-event', (e, input) => {      // browser shortcuts from Wyatt's keyboard (never from Muse's input)
      if (input.type === 'keyDown' && !this.agentInput && (input.control || input.alt || /^F\d+$/.test(input.key)) && this.m.shortcut(input)) e.preventDefault();
    });
    this.attachDebugger();
    const target = url || 'about:blank';
    if (/^https?:/i.test(target)) {
      // Websites wait until the page scripts are registered (permission state, fingerprint protection, passkeys);
      // a restored tab used to load first and run without them. about:blank gives CDP its renderer meanwhile.
      this.pendingUrl = target;
      wc.loadURL('about:blank').catch(() => {});
      Promise.race([this.ready, new Promise((r) => setTimeout(r, 3000))]).then(() => {
        if (wc.isDestroyed() || this.pendingUrl !== target) return;
        this.pendingUrl = null;
        wc.once('did-finish-load', () => { try { wc.navigationHistory.clear(); } catch (_) { /* older Electron */ } });
        wc.loadURL(target).catch(() => {});
      });
    } else {
      wc.loadURL(target).catch(() => {});   // always load something: no renderer = CDP calls wait forever
    }
  }

  attachDebugger() {
    const d = this.wc.debugger;
    d.attach('1.3');
    this.ctxId = null; this.mainFrameId = null;
    if (!this.cdpListening) {
      this.cdpListening = true;
      d.on('message', (_e, method, p) => this.onCdp(method, p));
      d.on('detach', () => { this.ctxId = null; });
    }
    const seed = this.m.seed(this.profile);
    const stealth = STEALTH_SRC.replaceAll('__SEED__', String(seed)).replaceAll('__NORMALIZE__', String(!!this.m.settings().fingerprint.normalize));
    this.ready = (async () => {
      await this.cdp('Page.enable');
      // Muse's copy reads pages, console and network for the agent. Wyatt's copy has no agent, and those debugger
      // features are what sign-in pages (Google) use to spot "software automation", so they stay off there.
      if (!this.m.mine || this.profile === 'bilby') {
        await this.cdp('Runtime.enable');
        await this.cdp('Network.enable', { maxPostDataSize: 0 });
        await this.cdp('Log.enable').catch(() => {});
      }
      await this.cdp('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
      await this.cdp('Emulation.setUserAgentOverride', this.googleUa ? { userAgent: this.m.googleUA } : { userAgent: this.m.userAgent, userAgentMetadata: this.m.uaMetadata }).catch(() => {});
      await this.cdp('Page.addScriptToEvaluateOnNewDocument', { source: stealth, runImmediately: true });
      await this.cdp('Page.addScriptToEvaluateOnNewDocument', { source: AGENT_SRC, worldName: WORLD, runImmediately: true });
      const tree = await this.cdp('Page.getFrameTree');
      this.mainFrameId = tree.frameTree.frame.id;
    })().catch((e) => this.m.log(`tab ${this.id}: debugger setup failed: ${e.message}`));
  }

  cdp(method, params = {}) { return this.wc.debugger.sendCommand(method, params); }

  // Input events don't finish while an alert/confirm is open, so stop waiting as soon as one opens.
  input(method, params) {
    if (this.internal()) return Promise.reject(new PageError('internal_page', 'this is one of Bilby Browser\'s own pages: open a website instead'));
    this.agentInput = true;
    clearTimeout(this.agentInputTimer);
    this.agentInputTimer = setTimeout(() => { this.agentInput = false; }, 400);
    const sent = this.cdp(method, params);
    sent.catch(() => {});
    return Promise.race([sent, new Promise((resolve) => {
      const iv = setInterval(() => { if (this.dialog) { clearInterval(iv); resolve('dialog'); } }, 25);
      sent.finally(() => clearInterval(iv));
    })]);
  }

  onCdp(method, p) {
    switch (method) {
      case 'Runtime.executionContextCreated': {
        const c = p.context;
        if (c.name === WORLD && c.auxData && c.auxData.frameId === this.mainFrameId) this.ctxId = c.id;
        break;
      }
      case 'Runtime.executionContextsCleared': this.ctxId = null; break;
      case 'Page.frameNavigated': if (!p.frame.parentId) { this.mainFrameId = p.frame.id; this.ctxId = null; } break;
      case 'Page.javascriptDialogOpening': {
        const dlg = { type: p.type, message: String(p.message || '').slice(0, 500), defaultPrompt: p.defaultPrompt || '' };
        this.dialogsSeen.push({ ...dlg });
        if (this.m.control === 'human' || /^bilby:/.test(this.wc.getURL())) { this.humanDialog(dlg); break; }
        if (p.type === 'alert') { this.cdp('Page.handleJavaScriptDialog', { accept: true }).catch(() => {}); }
        else { this.dialog = dlg; this.m.event('dialog', { tab: this.id, ...dlg }); this.m.changed(this); }
        break;
      }
      case 'Page.javascriptDialogClosed': this.dialog = null; break;
      case 'Page.fileChooserOpened':
        this.fileChooser = { backendNodeId: p.backendNodeId, mode: p.mode };
        this.dialogsSeen.push({ type: 'file_chooser', mode: p.mode });
        break;
      case 'Network.requestWillBeSent':
        this.inflight.set(p.requestId, { t: Date.now(), type: p.type });
        this.pushNet({ id: p.requestId, method: p.request.method, url: p.request.url.slice(0, 300), type: p.type, t: Date.now() });
        break;
      case 'Network.responseReceived': {
        const n = this.netLog.find((x) => x.id === p.requestId); if (n) n.status = p.response.status;
        break;
      }
      case 'Network.loadingFinished': case 'Network.loadingFailed': {
        this.inflight.delete(p.requestId);
        const n = this.netLog.find((x) => x.id === p.requestId);
        if (n) { n.ms = Date.now() - n.t; if (p.errorText) n.error = p.errorText; if (p.blockedReason) n.blocked = p.blockedReason; }
        break;
      }
      case 'Runtime.consoleAPICalled': {
        const text = (p.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.type)).join(' ').slice(0, 500);
        if (text.startsWith('__bilby_passkey__')) {
          this.passkey = { requested: true, supported: false, site: text.split(' ')[2] || '',
            note: 'This site wants a passkey. Bilby Browser can\'t do passkeys on Linux: ask Wyatt to take over and sign in another way.' };
          this.m.changed(this);
          break;
        }
        this.pushConsole({ level: p.type, text, t: Date.now() });
        break;
      }
      case 'Log.entryAdded': this.pushConsole({ level: p.entry.level, text: String(p.entry.text).slice(0, 500), source: p.entry.source, t: Date.now() }); break;
      default:
    }
  }

  async humanDialog(dlg) {
    let accept = true;
    if (dlg.type !== 'alert' && this.m.win) {
      const r = await dialog.showMessageBox(this.m.win, { type: 'question', message: dlg.message || 'Leave this page?',
        buttons: dlg.type === 'beforeunload' ? ['Stay', 'Leave'] : ['Cancel', 'OK'], defaultId: 1, cancelId: 0, noLink: true });
      accept = r.response === 1;
    } else if (this.m.win) {
      await dialog.showMessageBox(this.m.win, { type: 'info', message: dlg.message, buttons: ['OK'] });
    }
    this.cdp('Page.handleJavaScriptDialog', { accept, promptText: dlg.defaultPrompt || '' }).catch(() => {});
  }

  internal() { return !this.sleeping && /^bilby:/i.test(this.wc.getURL()); }

  pushConsole(e) { this.consoleLog.push(e); if (this.consoleLog.length > 300) this.consoleLog.shift(); }
  pushNet(e) { this.netLog.push(e); if (this.netLog.length > 400) this.netLog.shift(); }

  // ---- page-side calls (isolated world) ------------------------------------------------------
  async context() {
    await this.ready;
    if (this.ctxId) return this.ctxId;
    if (!this.mainFrameId) this.mainFrameId = (await this.cdp('Page.getFrameTree')).frameTree.frame.id;
    const { executionContextId } = await this.cdp('Page.createIsolatedWorld', { frameId: this.mainFrameId, worldName: WORLD });
    await this.cdp('Runtime.evaluate', { expression: AGENT_SRC, contextId: executionContextId });
    this.ctxId = executionContextId;
    return executionContextId;
  }

  async page(expr, { byValue = true, timeout = 15000 } = {}) {
    if (this.internal()) throw new PageError('internal_page', 'this is one of Bilby Browser\'s own pages (history, settings…): open a website instead');
    if (this.dialog) throw new PageError('dialog_open', `A ${this.dialog.type} dialog is open: "${this.dialog.message}". Answer it with page.dialog.`);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const contextId = await withTimeout(this.context(), 10000, 'the page is not responding');
        const r = await this.cdp('Runtime.evaluate', { expression: `(async () => { if (!window.__bilby) { throw new Error('not_ready'); } return ${expr}; })()`,
          contextId, returnByValue: byValue, awaitPromise: true, timeout });
        if (r.exceptionDetails) {
          const msg = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text;
          if (/not_ready/.test(msg)) { this.ctxId = null; await sleep(150); continue; }
          throw new PageError('page_error', String(msg).split('\n')[0]);
        }
        return byValue ? r.result.value : r.result;
      } catch (e) {
        if (e instanceof PageError) throw e;
        if (/context|Execution|Cannot find|destroyed|Target closed/i.test(e.message) && attempt < 2) { this.ctxId = null; await sleep(200); continue; }
        throw new PageError('page_unavailable', e.message);
      }
    }
    throw new PageError('page_unavailable', 'the page kept changing; try again');
  }

  // ---- input -------------------------------------------------------------------------------
  async mouseTo(x, y, human) {
    if (human) {
      const steps = 6 + Math.floor(Math.random() * 6);
      const { x: sx, y: sy } = this.mouse;
      for (let i = 1; i <= steps; i++) {
        const k = i / steps; const e = k * k * (3 - 2 * k);
        await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx + (x - sx) * e + (Math.random() - 0.5) * 2, y: sy + (y - sy) * e + (Math.random() - 0.5) * 2 });
        await sleep(8 + Math.random() * 18);
      }
    }
    await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    this.mouse = { x, y };
  }

  async clickAt(x, y, { button = 'left', double = false, human = false } = {}) {
    await this.mouseTo(x, y, human);
    const clicks = double ? 2 : 1;
    for (let c = 1; c <= clicks; c++) {
      await this.input('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: c });
      if (human) await sleep(40 + Math.random() * 70);
      await this.input('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: c });
      if (c < clicks) await sleep(60);
    }
  }

  async typeText(text, human) {
    if (!human) { await this.input('Input.insertText', { text }); return; }
    for (const ch of text) {
      if (ch === '\n') { await this.press('Enter'); continue; }
      await this.input('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch });
      await this.input('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      await sleep(30 + Math.random() * 90);
    }
  }

  async press(combo) {
    const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean);
    const keyName = parts.pop();
    let mods = 0;
    for (const p of parts.map((s) => s.toLowerCase())) {
      if (p === 'alt') mods |= 1; else if (p === 'ctrl' || p === 'control') mods |= 2;
      else if (p === 'meta' || p === 'cmd' || p === 'super') mods |= 4; else if (p === 'shift') mods |= 8;
      else throw new PageError('bad_key', `unknown modifier ${p}`);
    }
    const k = keyInfo(keyName, mods);
    await this.input('Input.dispatchKeyEvent', { type: k.text && !(mods & 6) ? 'keyDown' : 'rawKeyDown', modifiers: mods, key: k.key, code: k.code,
      windowsVirtualKeyCode: k.keyCode, text: (mods & 6) ? undefined : k.text, unmodifiedText: (mods & 6) ? undefined : k.text });
    await this.input('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: mods, key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode });
  }

  // ---- waits -------------------------------------------------------------------------------
  async waitLoad(timeout = 30000) {
    const until = Date.now() + Math.min(timeout, 5000);
    while (this.pendingUrl && Date.now() < until) await new Promise((r) => setTimeout(r, 50));   // the real page hasn't started yet
    const wc = this.wc;
    if (!wc.isLoading()) return true;
    return new Promise((resolve) => {
      const t = setTimeout(() => { wc.removeListener('did-stop-loading', done); resolve(false); }, timeout);
      function done() { clearTimeout(t); resolve(true); }
      wc.once('did-stop-loading', done);
    });
  }

  busyRequests() {
    const now = Date.now(); let n = 0;
    for (const r of this.inflight.values()) {
      if (IGNORE_FOR_IDLE.has(r.type)) continue;
      if (now - r.t > LONG_REQUEST_MS) continue;     // long-polling / analytics beacons that never finish
      n++;
    }
    return n;
  }

  async waitIdle({ quietMs = 500, timeout = 15000 } = {}) {
    const end = Date.now() + timeout;
    let quietSince = null;
    while (Date.now() < end) {
      const busy = this.wc.isLoadingMainFrame() || this.busyRequests() > 0;
      if (!busy) { quietSince = quietSince || Date.now(); if (Date.now() - quietSince >= quietMs) return true; }
      else quietSince = null;
      await sleep(50);
    }
    return false;
  }

  async cosmetics() {
    const url = this.wc.getURL();
    const css1 = this.m.blocker.cosmetics(url, null);
    if (css1) await this.wc.insertCSS(css1, { cssOrigin: 'user' });
    let dom = null;
    try { dom = await this.page('__bilby.cosmeticInfo()', { timeout: 5000 }); } catch (_) { /* page busy */ }
    const css2 = dom ? this.m.blocker.cosmetics(url, dom) : '';
    if (css2 && css2 !== css1) await this.wc.insertCSS(css2, { cssOrigin: 'user' });
    const st = this.m.blocker.stat(this.wc.id);
    st.cosmetic = (css1.match(/\{/g) || []).length + (css2.match(/\{/g) || []).length;
  }

  // ---- sleeping ----------------------------------------------------------------------------
  sleep() {
    if (this.sleeping) return;
    this.lastUrl = this.wc.getURL() || this.lastUrl;
    this.lastTitle = this.wc.getTitle() || this.lastTitle;
    this.m.detachView(this);
    this.wc.close();
    this.sleeping = true;
  }

  wake() {
    if (!this.sleeping) return false;
    this.sleeping = false;
    this.create(this.lastUrl);
    return true;
  }

  close() {
    this.m.detachView(this);
    if (!this.sleeping && !this.wc.isDestroyed()) this.wc.close();
  }
}

const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38], up: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40], down: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37], left: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39], right: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
};
function keyInfo(name, mods) {
  const k = KEYS[String(name).toLowerCase()];
  if (k) return { key: k[0], code: k[1], keyCode: k[2], text: k[3] };
  if (/^f([1-9]|1[0-2])$/i.test(name)) { const n = Number(name.slice(1)); return { key: name.toUpperCase(), code: name.toUpperCase(), keyCode: 111 + n }; }
  if (String(name).length === 1) {
    const ch = name; const up = ch.toUpperCase();
    const isLetter = /[a-z]/i.test(ch); const isDigit = /[0-9]/.test(ch);
    const text = (mods & 8) && isLetter ? up : ch;
    return { key: text, code: isLetter ? `Key${up}` : isDigit ? `Digit${ch}` : '', keyCode: up.charCodeAt(0), text };
  }
  throw new PageError('bad_key', `unknown key ${name}`);
}

module.exports = { Tab, PageError, keyInfo };
