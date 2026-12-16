'use strict';
// Control API: 127.0.0.1 only, bearer token, no browser Origins. HTTP: POST /v1/call {method, params} or
// POST /v1/<method>. WebSocket: /v1/ws with {id, method, params}; events are pushed as {event, data}.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const config = require('./config');
const vault = require('./vault');
const { PageError } = require('./tab');
const { normalizeUrl } = require('./util');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Calls that only look: they still work while Wyatt has control.
const READ_ONLY = new Set(['browser.status', 'tabs.list', 'page.snapshot', 'page.text', 'page.forms', 'page.tables',
  'page.screenshot', 'page.state', 'logs.console', 'logs.network', 'blocker.stats', 'downloads.list', 'vault.list',
  'profiles.list', 'settings.get', 'page.waitFor', 'page.waitIdle']);

const NO_TAB = 'No tab of yours is open yet. Open a page first with browser_open (give it a url); it opens a tab for you.';

class ApiError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }

function startApi(m, { version, headless, token: tokenIn, port: portIn }) {
  const s = { ...config.settings(), ...(portIn ? { port: portIn } : {}) };
  const token = tokenIn || config.token();
  const tokenBuf = Buffer.from(token);

  const authed = (req) => {
    if (req.headers.origin) return false;                     // web pages always send Origin; the agent doesn't
    const h = String(req.headers.authorization || '');
    const got = Buffer.from(h.startsWith('Bearer ') ? h.slice(7).trim() : '');
    return got.length === tokenBuf.length && crypto.timingSafeEqual(got, tokenBuf);
  };

  // ---- envelope ------------------------------------------------------------------------------
  async function snapshotState(t) {
    try { return await t.page('__bilby.state()', { timeout: 4000 }); } catch (_) { return null; }
  }

  async function envelope(t, before, extra = {}) {
    const st = t && !t.dialog ? await snapshotState(t) : null;
    const env = { ok: true, ...extra };
    if (t) {
      env.tab = t.id;
      env.url = t.pendingUrl || t.wc.getURL() || t.lastUrl;
      env.title = t.wc.getTitle();
      env.blocked = m.blocker.counts(t.wc.id);
      if (before) {
        env.changed = {
          navigated: before.navCount !== t.navCount || before.url !== env.url,
          urlChanged: before.url !== env.url,
          titleChanged: before.title !== env.title,
          domMutations: st && before.mutations != null ? Math.max(0, st.mutations - before.mutations) : null,
        };
      }
      const dialogs = t.dialogsSeen.splice(0);
      const newTabs = m.newTabs.splice(0);
      const downloads = m.downloads.filter((d) => !d.reported).map((d) => { d.reported = true; return d; });
      if (env.changed) Object.assign(env.changed, { dialogs, newTabs, downloads });
      else if (dialogs.length || newTabs.length || downloads.length) env.changed = { dialogs, newTabs, downloads };
      env.state = {
        control: m.control,
        paused: m.control === 'human',
        dialog: t.dialog,
        fileChooser: t.fileChooser ? { mode: t.fileChooser.mode } : null,
        otp: st ? st.otp : null,
        challenge: st ? st.challenge : false,
        paymentForm: st ? st.paymentForm : false,
        passkey: t.passkey,
        approvalPending: m.approvals.pending ? { kind: m.approvals.pending.kind, site: m.approvals.pending.site } : null,
        recovered: t.recovered || null,
        restoredFrom: t.restoredFrom || null,
      };
      t.recovered = false; t.restoredFrom = null;
      if (t.challenge !== !!(st && st.challenge)) { t.challenge = !!(st && st.challenge); m.paintUi(); }
      if (st && st.challenge) {
        env.state.hint = 'This page shows a CAPTCHA or bot check. Ask Wyatt to take over and solve it, then wait for control to come back.';
      }
    }
    return env;
  }

  async function before(t) {
    let mutations = null;
    if (!t.dialog) { try { mutations = await t.page('__bilby.mutations()', { timeout: 3000 }); } catch (_) { /* page busy */ } }
    return { url: t.wc.getURL(), title: t.wc.getTitle(), mutations, navCount: t.navCount };
  }

  // Run an action, then let the page settle: a navigation it started finishes loading, the network goes quiet.
  async function act(t, fn, { settle = true } = {}) {
    const b = await before(t);
    const startNav = t.wc.getURL();
    const extra = (await fn()) || {};
    if (settle && !t.dialog) {
      await sleep(120);
      if (t.wc.isLoadingMainFrame() || t.wc.getURL() !== startNav) await t.waitLoad(30000);
      await t.waitIdle({ quietMs: 300, timeout: 5000 });
    }
    return envelope(t, b, extra);
  }

  function tabFor(p) {
    // In Wyatt's own browser Muse only ever touches his own (Bilby profile) tabs, never Wyatt's.
    const id = m.mine && p.tab == null ? m.museTabId() : p.tab;
    // No tab yet: page tools never open one themselves (only opening a page does), and the message names the one
    // tool that fixes it. (Muse's tools: browser_open; API clients: page.navigate or tabs.open.)
    if (id == null && (m.mine || !m.tabs.get(m.active))) throw new ApiError('no_tab', NO_TAB, 404);
    const t = m.tab(id);
    if (!t) throw new ApiError('no_such_tab', id == null ? NO_TAB : `Tab ${id} isn't open (it may have been closed). List your tabs with browser_tabs, or open a page with browser_open.`, 404);
    if (m.mine && t.profile !== m.museProfile()) throw new ApiError('wyatt_tab', 'That is one of Wyatt\'s own tabs. You can only use your tabs (the Bilby swell); open one with tabs.open.', 403);
    if (m.mine && !t.sleeping && !t.wc.debugger.isAttached()) throw new ApiError('signing_in', 'Wyatt is signing this tab in (Google sign-in pages are his). Wait a moment, then try again.', 409);
    if (m.mine) m.museShow(t);
    return t;
  }

  async function guard(t, ref, kindHint) {
    const c = await t.page(`__bilby.classify(${JSON.stringify(ref)})`);
    if (c.error) throw new PageError(c.error, c.error === 'stale_ref' ? `${ref} is gone (the page changed): take a new snapshot` : c.error);
    for (const kind of ['money', 'destructive', 'send']) {
      if (c[kind] || kindHint === kind) {
        const r = await m.approvals.ask(kind, c.host, `"${c.text}" on ${c.host}`);
        if (!r.allowed) throw new PageError('not_approved', `Wyatt didn't approve "${c.text}" (${r.how})`, { approval: { kind, ...r } });
        return { approval: { kind, ...r } };
      }
    }
    return {};
  }

  async function clickRef(t, ref, p) {
    const pt = await t.page(`__bilby.point(${JSON.stringify(ref)})`);
    if (pt.error) throw new PageError(pt.error, pt.error === 'stale_ref' ? `${ref} is gone (the page changed): take a new snapshot` : `${ref} is ${pt.error.replace('_', ' ')}`);
    if (pt.covered && !p.force) throw new PageError('covered', `${ref} is covered by ${pt.covered.role} "${pt.covered.name}" (close it first, or pass force: true)`);
    if (pt.disabled && !p.force) throw new PageError('disabled', `${ref} is disabled`);
    await t.clickAt(pt.x, pt.y, { button: p.button || 'left', double: !!p.double, human: p.human ?? m.settings().humanInput });
    return pt;
  }

  function checkPaths(paths) {
    const roots = [config.paths.uploads, config.paths.downloads].map((r) => fs.realpathSync(r) + path.sep);
    return paths.map((p) => {
      const real = fs.realpathSync(String(p));
      if (!roots.some((r) => real.startsWith(r))) throw new ApiError('path_not_allowed', `uploads must come from ${config.paths.uploads} or ${config.paths.downloads}`);
      return real;
    });
  }

  // ---- methods -------------------------------------------------------------------------------
  const methods = {
    'browser.status': async () => ({ ok: true, version, headless, control: m.control, tabs: m.order.length, active: m.active,
      api: { host: s.host, port: s.port }, downloadsDir: config.paths.downloads, uploadsDir: config.paths.uploads,
      blocking: m.settings().blocking.enabled, approvalPending: m.approvals.pending ? m.approvals.pending.kind : null }),
    'settings.get': async () => ({ ok: true, settings: { ...m.settings() } }),

    'profiles.list': async () => {
      const dir = path.join(config.paths.data, 'Partitions');
      let names = [];
      try { names = fs.readdirSync(dir); } catch (_) { /* none yet */ }
      if (m.mine) return { ok: true, profiles: [m.museProfile()] };
      return { ok: true, profiles: [...new Set([m.settings().defaultProfile, ...names])] };
    },

    'tabs.list': async () => ({ ok: true, active: m.mine ? m.museTabId() : m.active, tabs: m.order.map((id) => m.tabs.get(id)).filter((t) => t && (!m.mine || t.profile === m.museProfile())).map((t) => ({
      tab: t.id, profile: t.profile, url: t.sleeping || t.pendingUrl ? (t.pendingUrl || t.lastUrl) : (t.wc.getURL() || t.lastUrl), title: t.sleeping ? t.lastTitle : t.wc.getTitle(),
      active: t.id === m.active, sleeping: t.sleeping, loading: !t.sleeping && t.wc.isLoading(), opener: t.opener })) }),
    'tabs.open': async (p) => {
      if (/^bilby:/i.test(p.url || '')) throw new ApiError('internal_page', 'Bilby Browser\'s own pages are for Wyatt only');
      const t = m.open({ url: p.url || 'about:blank', profile: m.mine ? m.museProfile() : p.profile, background: m.mine ? true : !!p.background, byAgent: true });
      if (m.mine) m.museShow(t);
      await t.ready;
      if (p.url && p.wait !== 'none') { await t.waitLoad(p.timeout || 30000); if (p.wait === 'networkidle') await t.waitIdle({ timeout: p.timeout || 15000 }); }
      return envelope(t, null);
    },
    'tabs.close': async (p) => {
      if (!m.close(Number(p.tab))) throw new ApiError('no_such_tab', `no tab ${p.tab}`, 404);
      return { ok: true, active: m.active };
    },
    'tabs.switch': async (p) => { const t = tabFor(p); m.showTab(t); return envelope(t, null); },

    'page.navigate': async (p) => {
      if (!p.url) throw new ApiError('bad_params', 'url is required');
      // Opening a page with no tab of your own yet just opens one (same as tabs.open), and says so.
      if (p.tab == null && (m.mine ? m.museTabId() == null : !m.tabs.get(m.active))) {
        const env = await methods['tabs.open']({ url: p.url, wait: p.wait, timeout: p.timeout });
        return { ...env, openedTab: true };
      }
      const t = tabFor(p);
      if (/^bilby:/i.test(p.url)) throw new ApiError('internal_page', 'Bilby Browser\'s own pages are for Wyatt only');
      const b = await before(t);
      let error = null;
      t.navCount = (t.navCount || 0) + 1;
      t.byAgent = true;
      try { await t.wc.loadURL(normalizeUrl(p.url, m.settings().searchEngine)); } catch (e) { error = e.code || e.message; }
      if (p.wait === 'networkidle') await t.waitIdle({ timeout: p.timeout || 15000 });
      const env = await envelope(t, b);
      if (error && !/ERR_ABORTED/.test(error)) { env.ok = false; env.error = { code: 'navigation_failed', message: error }; }
      return env;
    },
    'page.back': async (p) => { const t = tabFor(p); return act(t, () => { if (!t.wc.navigationHistory.canGoBack()) throw new PageError('no_history', 'nothing to go back to'); t.wc.navigationHistory.goBack(); }); },
    'page.forward': async (p) => { const t = tabFor(p); return act(t, () => { if (!t.wc.navigationHistory.canGoForward()) throw new PageError('no_history', 'nothing to go forward to'); t.wc.navigationHistory.goForward(); }); },
    'page.reload': async (p) => { const t = tabFor(p); return act(t, () => { t.wc.reload(); }); },

    'page.state': async (p) => envelope(tabFor(p), null),
    'page.snapshot': async (p) => {
      const t = tabFor(p);
      const snap = await t.page(`__bilby.snapshot(${JSON.stringify({ max: p.max || 400, viewportOnly: !!p.viewportOnly })})`);
      const env = await envelope(t, null);
      env.elements = snap.elements; env.total = snap.total; env.truncated = snap.truncated; env.headings = snap.headings;
      return env;
    },
    'page.text': async (p) => {
      const t = tabFor(p);
      const r = await t.page(`__bilby.textOf(${JSON.stringify(p.mode === 'full' ? 'full' : 'readable')}, ${Number(p.maxChars) || 20000})`);
      return { ...(await envelope(t, null)), content: r };
    },
    'page.forms': async (p) => { const t = tabFor(p); const forms = await t.page('__bilby.forms()'); return { ...(await envelope(t, null)), forms }; },
    'page.tables': async (p) => { const t = tabFor(p); const tables = await t.page(`__bilby.tables(${Number(p.maxRows) || 200})`); return { ...(await envelope(t, null)), tables }; },

    'page.screenshot': async (p) => {
      const t = tabFor(p);
      if (t.internal()) throw new PageError('internal_page', 'Bilby Browser\'s own pages are for Wyatt only');
      const format = p.format === 'jpeg' ? 'jpeg' : 'png';
      let labels = null;
      if (p.labels) labels = await t.page('__bilby.labels(true)');
      try {
        const opts = { format, quality: format === 'jpeg' ? (p.quality || 80) : undefined };
        if (p.full && !p.labels) {
          const lm = await t.cdp('Page.getLayoutMetrics');
          const cs = lm.cssContentSize || lm.contentSize;
          opts.captureBeyondViewport = true;
          opts.clip = { x: 0, y: 0, width: Math.ceil(cs.width), height: Math.min(Math.ceil(cs.height), 16000), scale: 1 };
        }
        const shot = await t.cdp('Page.captureScreenshot', opts);
        const env = await envelope(t, null);
        env.image = { format, base64: shot.data };
        if (labels) env.labels = labels;
        if (p.save) {
          const f = path.join(config.paths.downloads, `screenshot-${Date.now()}.${format}`);
          fs.writeFileSync(f, Buffer.from(shot.data, 'base64'));
          env.image.file = f;
          if (p.save === 'file-only') delete env.image.base64;
        }
        return env;
      } finally {
        if (labels) await t.page('__bilby.labels(false)').catch(() => {});
      }
    },

    'act.click': async (p) => {
      const t = tabFor(p);
      let extra = {};
      if (p.ref) extra = await guard(t, p.ref);
      else if (!(Number.isFinite(p.x) && Number.isFinite(p.y))) throw new ApiError('bad_params', 'give ref, or x and y');
      else if (!p.allowUnchecked) {
        // A coordinate click can't be classified; ask for anything that looks like a checkout page.
        const st = await snapshotState(t);
        if (st && st.paymentForm) extra = await guardKind(t, 'money', `click at ${p.x},${p.y} on a page with card fields`);
      }
      return act(t, async () => {
        if (p.ref) await clickRef(t, p.ref, p);
        else await t.clickAt(p.x, p.y, { button: p.button || 'left', double: !!p.double, human: p.human ?? m.settings().humanInput });
        return extra;
      });
    },

    'act.type': async (p) => {
      const t = tabFor(p);
      if (typeof p.text !== 'string') throw new ApiError('bad_params', 'text is required');
      let extra = {};
      if (p.ref) {
        const d = await t.page(`__bilby.describeRef(${JSON.stringify(p.ref)})`);
        if (!d) throw new PageError('stale_ref', `${p.ref} is gone (the page changed): take a new snapshot`);
        if (d.type === 'password') throw new PageError('use_vault', 'Bilby never types passwords: use vault.fill with a credential reference');
        if (p.submit) {
          const f = await t.page(`__bilby.formOf(${JSON.stringify(p.ref)})`);
          if (f && f.submitRef) extra = await guard(t, f.submitRef);
        }
      }
      return act(t, async () => {
        if (p.ref) {
          await clickRef(t, p.ref, { force: true });
          await t.page(`__bilby.focusRef(${JSON.stringify(p.ref)})`);
        }
        if (p.clear !== false && p.ref) { await t.press('ctrl+a'); await t.press('Backspace'); }
        await t.typeText(p.text, p.human ?? m.settings().humanInput);
        if (p.submit) await t.press('Enter');
        return extra;
      });
    },

    'act.press': async (p) => {
      const t = tabFor(p);
      if (!p.keys) throw new ApiError('bad_params', 'keys is required, e.g. "Enter" or "ctrl+a"');
      let extra = {};
      if (/^(ctrl|meta)\+enter$/i.test(p.keys)) extra = await guardKind(t, 'send', `${p.keys} (sends in Gmail, Chat and most editors)`);
      else if (/^enter$/i.test(p.keys)) {
        const ref = await t.page('__bilby.activeRef()');
        if (ref) {
          const f = await t.page(`__bilby.formOf(${JSON.stringify(ref)})`);
          if (f && f.submitRef) extra = await guard(t, f.submitRef);
        }
      }
      return act(t, async () => { for (let i = 0; i < Math.min(50, p.repeat || 1); i++) await t.press(p.keys); return extra; });
    },

    'act.select': async (p) => {
      const t = tabFor(p);
      return act(t, async () => {
        const r = await t.page(`__bilby.select(${JSON.stringify(p.ref)}, ${JSON.stringify(p.values ?? p.value)})`);
        if (r.error) throw new PageError(r.error, r.error === 'no_such_option' ? `no option like ${JSON.stringify(p.values ?? p.value)}; options: ${r.options.join(' | ')}` : r.error);
        return { selected: r.selected };
      });
    },

    'act.check': async (p) => {
      const t = tabFor(p);
      const d = await t.page(`__bilby.describeRef(${JSON.stringify(p.ref)})`);
      if (!d) throw new PageError('stale_ref', `${p.ref} is gone: take a new snapshot`);
      const want = p.checked !== false;
      if (!!d.checked === want) return envelope(t, null, { unchanged: true });
      return act(t, () => clickRef(t, p.ref, p).then(() => ({})));
    },

    'act.scroll': async (p) => {
      const t = tabFor(p);
      return act(t, async () => {
        if (p.ref) { const pt = await t.page(`__bilby.point(${JSON.stringify(p.ref)})`); if (pt.error) throw new PageError(pt.error, pt.error); return {}; }
        const b = t.view.getBounds();
        await t.input('Input.dispatchMouseEvent', { type: 'mouseWheel', x: b.width / 2, y: b.height / 2, deltaX: Number(p.dx || 0), deltaY: Number(p.dy ?? 600) });
        return {};
      }, { settle: true });
    },

    'act.upload': async (p) => {
      const t = tabFor(p);
      const files = checkPaths(Array.isArray(p.paths) ? p.paths : [p.paths]);
      return act(t, async () => {
        if (p.ref) {
          const obj = await t.page(`__bilby.el(${JSON.stringify(p.ref)})`, { byValue: false });
          if (!obj || !obj.objectId) throw new PageError('stale_ref', `${p.ref} is gone`);
          await t.cdp('DOM.setFileInputFiles', { files, objectId: obj.objectId });
        } else if (t.fileChooser) {
          await t.cdp('DOM.setFileInputFiles', { files, backendNodeId: t.fileChooser.backendNodeId });
          t.fileChooser = null;
        } else throw new ApiError('bad_params', 'give the file input ref (or click the upload button first)');
        return { uploaded: files };
      });
    },

    'page.dialog': async (p) => {
      const t = tabFor(p);
      if (!t.dialog) throw new PageError('no_dialog', 'no dialog is open');
      const accept = p.action !== 'dismiss';
      await t.cdp('Page.handleJavaScriptDialog', { accept, promptText: p.text });
      t.dialog = null;
      return act(t, () => ({ answered: accept ? 'accepted' : 'dismissed' }));
    },

    'page.evaluate': async (p) => {
      const t = tabFor(p);
      if (typeof p.expression !== 'string') throw new ApiError('bad_params', 'expression is required');
      const main = p.world === 'main';
      let extra = {};
      if (main) extra = await guardKind(t, 'evalMainWorld', p.expression.slice(0, 300));
      return act(t, async () => {
        const r = await t.cdp('Runtime.evaluate', { expression: p.expression, returnByValue: true, awaitPromise: true, timeout: 10000,
          ...(main ? {} : { contextId: await t.context() }) });
        if (r.exceptionDetails) throw new PageError('page_error', (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text).split('\n')[0]);
        let value = r.result.value;
        const json = JSON.stringify(value);
        if (json && json.length > 100000) value = { truncated: true, preview: json.slice(0, 100000) };
        return { ...extra, value };
      }, { settle: !!p.settle });
    },

    'page.waitFor': async (p) => {
      const t = tabFor(p);
      const q = { ref: p.ref, selector: p.selector, text: p.text };
      const want = p.state !== 'hidden';
      const end = Date.now() + Math.min(Number(p.timeout) || 10000, 120000);
      while (Date.now() < end) {
        let ok = false;
        try { ok = (await t.page(`__bilby.waitProbe(${JSON.stringify(q)})`, { timeout: 3000 })) === want; } catch (e) { if (e.code === 'dialog_open') throw e; }
        if (ok) return envelope(t, null, { found: want });
        await sleep(150);
      }
      const env = await envelope(t, null); env.ok = false; env.error = { code: 'timeout', message: 'waited, not found' };
      return env;
    },
    'page.waitIdle': async (p) => {
      const t = tabFor(p);
      await t.waitLoad(Number(p.timeout) || 30000);
      const idle = await t.waitIdle({ quietMs: Number(p.quietMs) || 500, timeout: Number(p.timeout) || 15000 });
      return envelope(t, null, { idle, inflight: t.busyRequests() });
    },

    'logs.console': async (p) => { const t = tabFor(p); return { ok: true, tab: t.id, entries: t.consoleLog.slice(-(Number(p.n) || 50)) }; },
    'logs.network': async (p) => {
      const t = tabFor(p);
      const n = Number(p.n) || 50;
      let e = t.netLog;
      if (p.failedOnly) e = e.filter((x) => x.error || (x.status >= 400));
      return { ok: true, tab: t.id, entries: e.slice(-n).map(({ id, ...rest }) => rest) };
    },

    'blocker.stats': async (p) => { const t = tabFor(p); return { ok: true, tab: t.id, url: t.wc.getURL(), blocked: m.blocker.counts(t.wc.id) }; },
    'blocker.site': async (p) => {
      if (!p.host) throw new ApiError('bad_params', 'host is required');
      const st = { ...m.settings() }; st.blocking = { ...st.blocking };
      const list = new Set(st.blocking.allowlist || []);
      const host = String(p.host).toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
      if (p.enabled === false) list.add(host); else list.delete(host);
      st.blocking.allowlist = [...list];
      config.saveSettings(st);
      return { ok: true, host, blocking: p.enabled !== false, allowlist: st.blocking.allowlist, note: 'reload the page to apply' };
    },
    'blocker.update': async () => ({ ok: true, ...(await m.blocker.update(true)) }),
    'blocker.lists': async (p) => {
      const st = { ...m.settings() }; st.blocking = { ...st.blocking };
      const lists = new Set(st.blocking.customLists || []);
      if (p.add) { if (!/^https:\/\//.test(p.add)) throw new ApiError('bad_params', 'list URLs must be https'); lists.add(p.add); }
      if (p.remove) lists.delete(p.remove);
      st.blocking.customLists = [...lists];
      config.saveSettings(st);
      if (p.add || p.remove) await m.blocker.update(true);
      return { ok: true, customLists: st.blocking.customLists };
    },

    ...(process.env.BILBY_BROWSER_TEST_RESOLVE ? {           // test mode only: simulate Wyatt's Take over / Hand back
      'test.control': async (p) => { m.setControl(p.control === 'human' ? 'human' : 'agent'); return { ok: true, control: m.control }; },
    } : {}),
    'downloads.list': async () => ({ ok: true, folder: config.paths.downloads, downloads: m.downloads }),

    'vault.list': async () => ({ ok: true, credentials: await vault.list() }),
    'vault.fill': async (p) => {
      const t = tabFor(p);
      if (!p.ref || !p.credential) throw new ApiError('bad_params', 'ref (the field) and credential (the vault reference) are required');
      const info = await vault.info(p.credential);
      if (!info) throw new PageError('no_such_credential', `no saved credential "${p.credential}" (Wyatt adds them with: bilby-browser vault add)`);
      const host = new URL(t.wc.getURL()).hostname;
      if (!vault.siteMatches(host, info.site)) throw new PageError('wrong_site', `credential "${p.credential}" is for ${info.site}, this page is ${host}`);
      const d = await t.page(`__bilby.describeRef(${JSON.stringify(p.ref)})`);
      if (!d) throw new PageError('stale_ref', `${p.ref} is gone: take a new snapshot`);
      const part = p.part || (d.type === 'password' ? 'password' : 'username');
      if (part === 'password' && d.type !== 'password') throw new PageError('not_a_password_field', 'passwords only go into password fields');
      const appr = await guardKind(t, 'vault', `Fill the ${part} for "${p.credential}" on ${host}`);
      const value = await vault.secret(p.credential, part);
      if (!value) throw new PageError('no_such_credential', `"${p.credential}" has no ${part}`);
      return act(t, async () => {
        await clickRef(t, p.ref, { force: true });
        await t.page(`__bilby.focusRef(${JSON.stringify(p.ref)})`);
        await t.press('ctrl+a'); await t.press('Backspace');
        await t.input('Input.insertText', { text: value });
        return { ...appr, filled: part };            // never the value
      });
    },
  };

  async function guardKind(t, kind, detail) {
    let host = '';
    try { host = new URL(t.wc.getURL()).hostname; } catch (_) { /* about:blank */ }
    const r = await m.approvals.ask(kind, host, detail);
    if (!r.allowed) throw new PageError('not_approved', `Wyatt didn't approve this (${r.how})`, { approval: { kind, ...r } });
    return { approval: { kind, ...r } };
  }

  async function call(method, params) {
    const fn = methods[method];
    if (!fn) throw new ApiError('unknown_method', `unknown method ${method}`, 404);
    if (m.mine && (/^vault\./.test(method) || method === 'test.control')) {
      throw new ApiError('not_here', 'Not available in Wyatt\'s browser yet (his passwords stay his).', 403);
    }
    if (m.control === 'human' && !READ_ONLY.has(method) && method !== 'test.control') {
      throw new ApiError('paused', 'Wyatt has control of the browser. Wait for a "control" event (or poll browser.status) before acting.', 423);
    }
    if (!READ_ONLY.has(method)) {           // The Tide: Bilby's wave shimmers while he's riding it
      const rt = m.tabs.get(params && params.tab != null ? Number(params.tab) : (m.mine ? m.museTabId() : m.active));
      if (rt) { rt.agentAt = Date.now(); m.paintUi(); clearTimeout(m.rideTimer); m.rideTimer = setTimeout(() => m.paintUi(), 8100); }
    }
    try {
      return await fn(params || {});
    } catch (e) {
      if (e instanceof ApiError) throw e;
      const t = m.tabs.get(params && params.tab != null ? Number(params.tab) : m.active);
      const env = t && !t.sleeping ? await envelope(t, null).catch(() => ({ ok: false })) : {};
      env.ok = false;
      env.error = { code: e.code || 'error', message: e.message, ...(e.extra || {}) };
      return env;
    }
  }

  // ---- transport -----------------------------------------------------------------------------
  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => { const b = JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(b); };
    const url = new URL(req.url, 'http://x');
    // Health is the one thing answered without the token (just "up" and the version), so a plain curl can check
    // the service. Web pages still get nothing: any request with an Origin header is refused.
    if (req.method === 'GET' && url.pathname === '/v1/health' && !req.headers.origin) return send(200, { ok: true, version });
    if (!authed(req)) return send(req.headers.origin ? 403 : 401, { ok: false, error: { code: 'unauthorized', message: 'bearer token required; browser origins are refused' } });
    if (req.method !== 'POST' || !url.pathname.startsWith('/v1/')) return send(404, { ok: false, error: { code: 'not_found' } });
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 5e6) return send(413, { ok: false, error: { code: 'too_large' } }); }
    let data = {};
    try { data = body ? JSON.parse(body) : {}; } catch (_) { return send(400, { ok: false, error: { code: 'bad_json' } }); }
    const method = url.pathname === '/v1/call' ? data.method : url.pathname.slice(4);
    const params = url.pathname === '/v1/call' ? data.params : data;
    try { send(200, await call(method, params)); } catch (e) { send(e.status || 500, { ok: false, error: { code: e.code || 'error', message: e.message } }); }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 5e6 });
  server.on('upgrade', (req, sock, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/v1/ws' || !authed(req)) { sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, (ws) => {
      m.listeners.add(ws);
      ws.on('close', () => m.listeners.delete(ws));
      ws.on('message', async (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch (_) { return ws.send(JSON.stringify({ error: { code: 'bad_json' } })); }
        try { ws.send(JSON.stringify({ id: msg.id, result: await call(msg.method, msg.params) })); } catch (e) {
          ws.send(JSON.stringify({ id: msg.id, error: { code: e.code || 'error', message: e.message, status: e.status } }));
        }
      });
      ws.send(JSON.stringify({ event: 'hello', data: { version, control: m.control } }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(s.port, s.host === '127.0.0.1' || s.host === '::1' ? s.host : '127.0.0.1', () => resolve({ host: '127.0.0.1', port: server.address().port, server }));
  });
}

module.exports = { startApi, READ_ONLY };
