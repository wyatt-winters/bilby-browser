'use strict';
// Native ad and tracker blocking on the network layer (session.webRequest), plus cosmetic hiding.
// Two engines so every block is counted as "ads" or "trackers".
const fs = require('fs');
const path = require('path');
const { FiltersEngine, Request } = require('@ghostery/adblocker');
const { getDomain, getHostname } = require('tldts-experimental');
const { paths, settings, DEFAULT_LISTS } = require('./config');

const ENGINE_OPTS = { enableCompression: true, loadCosmeticFilters: true, loadNetworkFilters: true, loadGenericCosmeticsFilters: true };
const WEEK = 7 * 24 * 3600 * 1000;
const TRACKING_PARAMS = /^(utm_[a-z_]+|fbclid|gclid|gclsrc|dclid|gbraid|wbraid|msclkid|mc_eid|mc_cid|igshid|yclid|_hsenc|_hsmi|mkt_tok|vero_id|oly_anon_id|oly_enc_id|rb_clickid|s_cid|ttclid|twclid|li_fat_id|epik|scclid|srsltid|_ga|_gl|ref_src|spm)$/i;

const TYPES = {
  mainFrame: 'main_frame', subFrame: 'sub_frame', stylesheet: 'stylesheet', script: 'script', image: 'image',
  font: 'font', object: 'object', xhr: 'xmlhttprequest', ping: 'ping', cspReport: 'csp_report', media: 'media',
  webSocket: 'websocket', other: 'other',
};

// Google's own sites (sign-in hands the session across these): same browser identity everywhere, cookies untouched.
const GOOGLE_HOST = /(^|\.)(google\.[a-z]{2,3}(\.[a-z]{2})?|youtube\.com|gmail\.com)$/i;
// Google apps that only work as Chrome (Meet's calls fail when it thinks it's Firefox): they keep the Chrome identity.
const CHROME_APP = /^meet\.google\.com$/i;
const hostOfUrl = (u) => { try { return new URL(u).hostname; } catch (_) { return ''; } };

class Blocker {
  constructor(log = () => {}, onBlocked = () => {}) {
    this.log = log;
    this.onBlocked = onBlocked;        // lifetime counters for the new tab page
    this.engines = { ads: null, trackers: null };
    this.stats = new Map();        // webContentsId -> {ads, trackers, params, cookies, cosmetic, top: [host...]}
    this.topUrl = new Map();       // webContentsId -> current page URL
  }

  listFile(url) { return path.join(paths.lists, url.replace(/[^a-z0-9.]+/gi, '_')); }

  bundled(url) {
    const f = path.join(paths.bundledLists, url.replace(/[^a-z0-9.]+/gi, '_'));
    return fs.existsSync(f) ? f : null;
  }

  readList(url) {
    for (const f of [this.listFile(url), this.bundled(url)]) {
      if (f && fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
    }
    return '';
  }

  listsFor(cat) {
    const s = settings().blocking;
    return cat === 'ads' ? [...DEFAULT_LISTS.ads, ...(s.customLists || [])] : DEFAULT_LISTS.trackers;
  }

  async load() {
    for (const cat of ['ads', 'trackers']) {
      const cache = path.join(paths.engines, `${cat}.bin`);
      const stamp = this.listsFor(cat).map((u) => { try { return fs.statSync(this.listFile(u)).mtimeMs; } catch (_) { return 0; } }).join(',');
      const stampFile = cache + '.stamp';
      try {
        if (fs.existsSync(cache) && fs.readFileSync(stampFile, 'utf8') === stamp + '|' + this.listsFor(cat).join(',')) {
          this.engines[cat] = FiltersEngine.deserialize(new Uint8Array(fs.readFileSync(cache)));
          continue;
        }
      } catch (_) { /* rebuild */ }
      const text = this.listsFor(cat).map((u) => this.readList(u)).join('\n');
      this.engines[cat] = FiltersEngine.parse(text, ENGINE_OPTS);
      try {
        fs.writeFileSync(cache, Buffer.from(this.engines[cat].serialize()));
        fs.writeFileSync(stampFile, stamp + '|' + this.listsFor(cat).join(','));
      } catch (_) { /* cache is optional */ }
    }
    this.log(`blocker: lists loaded`);
  }

  // Weekly refresh from the list authors' own URLs. The only traffic the browser starts by itself.
  async update(force = false) {
    if (!force && !settings().blocking.autoUpdate) return { updated: 0, skipped: 'autoUpdate is off' };
    let updated = 0; const failed = [];
    const urls = [...new Set([...this.listsFor('ads'), ...this.listsFor('trackers')])];
    for (const url of urls) {
      const f = this.listFile(url);
      let age = Infinity;
      try { age = Date.now() - fs.statSync(f).mtimeMs; } catch (_) { /* never fetched */ }
      if (!force && age < WEEK) continue;
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'BilbyBrowser-lists' }, signal: AbortSignal.timeout(30000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const text = await r.text();
        if (text.length < 100) throw new Error('empty list');
        fs.writeFileSync(f + '.tmp', text); fs.renameSync(f + '.tmp', f);
        updated++;
      } catch (e) { failed.push({ url, error: String(e.message || e) }); }
    }
    if (updated) await this.load();
    return { updated, failed };
  }

  stat(id) {
    if (!this.stats.has(id)) this.stats.set(id, { ads: 0, trackers: 0, params: 0, cookies: 0, cosmetic: 0, hosts: {} });
    return this.stats.get(id);
  }
  resetPage(id, url) { this.stats.delete(id); this.topUrl.set(id, url); }
  counts(id) {
    const s = this.stat(id);
    const top = Object.entries(s.hosts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([h, n]) => `${h} (${n})`);
    return { ads: s.ads, trackers: s.trackers, total: s.ads + s.trackers, paramsStripped: s.params, cookiesStripped: s.cookies,
      cosmeticRules: s.cosmetic, topBlockedHosts: top, heavy: s.ads + s.trackers >= 30 };
  }

  allowed(host) {
    const list = settings().blocking.allowlist || [];
    return list.some((h) => host === h || host.endsWith('.' + h));
  }

  pageHost(id, details) {
    const top = details.resourceType === 'mainFrame' ? details.url : (this.topUrl.get(id) || details.referrer || '');
    return getHostname(top) || '';
  }

  match(cat, details, sourceUrl) {
    const e = this.engines[cat];
    if (!e) return null;
    const req = Request.fromRawDetails({ url: details.url, sourceUrl, type: TYPES[details.resourceType] || 'other' });
    const m = e.match(req);
    return m.match ? m : null;
  }

  attach(ses) {
    ses.webRequest.onBeforeRequest((details, cb) => {
      try {
        const s = settings().blocking;
        const id = details.webContentsId;
        if (details.resourceType === 'mainFrame') {
          if (GOOGLE_HOST.test(hostOfUrl(details.url))) return cb({});
          if (s.stripTrackingParams) {
            const clean = stripParams(details.url);
            if (clean !== details.url) { this.stat(id).params++; this.onBlocked('params'); return cb({ redirectURL: clean }); }
          }
          return cb({});
        }
        if (!s.enabled || !/^https?:|^wss?:/.test(details.url)) return cb({});
        if (/^(accounts|meet)\.google\./.test(hostOfUrl(this.topUrl.get(id) || ''))) return cb({});   // never break Google sign-in or a Meet call
        const host = this.pageHost(id, details);
        if (host && this.allowed(host)) return cb({});
        const source = this.topUrl.get(id) || details.referrer || details.url;
        for (const cat of ['trackers', 'ads']) {
          const m = this.match(cat, details, source);
          if (m) {
            const st = this.stat(id); st[cat]++; this.onBlocked(cat);
            const h = getHostname(details.url) || '?'; st.hosts[h] = (st.hosts[h] || 0) + 1;
            // Some rules swap the script for a harmless stand-in (so the page doesn't break); still counted.
            if (m.redirect && m.redirect.dataUrl) return cb({ redirectURL: m.redirect.dataUrl });
            return cb({ cancel: true });
          }
        }
      } catch (_) { /* never block on our own error */ }
      cb({});
    });

    // Cross-site cookies: "block-all" strips them from every cross-site subresource.
    ses.webRequest.onBeforeSendHeaders((details, cb) => {
      const onMeet = CHROME_APP.test(hostOfUrl(details.resourceType === 'mainFrame' ? details.url : (this.topUrl.get(details.webContentsId) || '')));
      if (this.googleUA && !onMeet && GOOGLE_HOST.test(hostOfUrl(details.url))) {    // see tab.js: Google sites see Firefox (not Meet)
        const h = {};
        for (const [k, v] of Object.entries(details.requestHeaders)) if (!/^sec-ch-ua/i.test(k) && k.toLowerCase() !== 'user-agent') h[k] = v;
        h['User-Agent'] = this.googleUA;
        return cb({ requestHeaders: h });
      }
      const s = settings().blocking;
      if (s.thirdPartyCookies === 'block-all' && details.resourceType !== 'mainFrame' && this.crossSite(details) && !GOOGLE_HOST.test(hostOfUrl(details.url))) {
        const h = { ...details.requestHeaders };
        for (const k of Object.keys(h)) if (k.toLowerCase() === 'cookie') { delete h[k]; this.stat(details.webContentsId).cookies++; }
        return cb({ requestHeaders: h });
      }
      cb({ requestHeaders: details.requestHeaders });
    });
    ses.webRequest.onHeadersReceived((details, cb) => {
      // An extension's own side panel may show its site in a frame (Chrome extensions lift the site's "don't frame me"
      // headers for that with declarativeNetRequest, which this browser doesn't have): allow just that case.
      if (this.allowEmbed && details.resourceType === 'subFrame' && this.allowEmbed(details)) {
        const h = {};
        for (const [k, v] of Object.entries(details.responseHeaders || {})) {
          const lk = k.toLowerCase();
          if (lk === 'x-frame-options') continue;
          if (lk === 'content-security-policy') { h[k] = [].concat(v).map((x) => String(x).split(';').filter((d) => !/^\s*frame-ancestors\b/i.test(d)).join(';')); continue; }
          h[k] = v;
        }
        return cb({ responseHeaders: h });
      }
      const s = settings().blocking;
      if (s.thirdPartyCookies === 'block-all' && details.resourceType !== 'mainFrame' && this.crossSite(details) && !GOOGLE_HOST.test(hostOfUrl(details.url))) {
        const h = { ...details.responseHeaders };
        for (const k of Object.keys(h)) if (k.toLowerCase() === 'set-cookie') delete h[k];
        return cb({ responseHeaders: h });
      }
      cb({ responseHeaders: details.responseHeaders });
    });
  }

  crossSite(details) {
    const top = this.topUrl.get(details.webContentsId);
    if (!top) return false;
    const a = getDomain(top); const b = getDomain(details.url);
    return !!(a && b && a !== b);
  }

  // Cosmetic CSS for a page (hostname rules first, then generic rules for classes/ids present).
  cosmetics(url, dom) {
    const s = settings().blocking;
    const e = this.engines.ads;
    if (!e || !s.enabled || !s.cosmetic) return '';
    const hostname = getHostname(url) || '';
    if (!hostname || this.allowed(hostname)) return '';
    const domain = getDomain(url) || hostname;
    const { styles } = e.getCosmeticsFilters({
      url, hostname, domain,
      classes: dom ? dom.classes : undefined, ids: dom ? dom.ids : undefined, hrefs: dom ? dom.hrefs : undefined,
      getBaseRules: true, getInjectionRules: false, getExtendedRules: false, getRulesFromHostname: true, getRulesFromDOM: !!dom,
    });
    return styles || '';
  }
}

function stripParams(url) {
  let u;
  try { u = new URL(url); } catch (_) { return url; }
  let changed = false;
  for (const k of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(k)) { u.searchParams.delete(k); changed = true; }
  return changed ? u.toString() : url;
}

Blocker.GOOGLE_HOST = GOOGLE_HOST;
Blocker.CHROME_APP = CHROME_APP;
module.exports = { Blocker, stripParams };
