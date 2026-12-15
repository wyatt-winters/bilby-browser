'use strict';
// Wyatt-facing data: history, bookmarks, lifetime Shields stats. Small JSON files, written in the background.
// Private tabs never write here.
const fs = require('fs');
const path = require('path');
const { paths } = require('./config');

class JsonFile {
  constructor(name, empty) {
    this.file = path.join(paths.data, name);
    this.isNew = !fs.existsSync(this.file);
    try { this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { this.data = empty; }
  }
  save() {
    clearTimeout(this.t);
    this.t = setTimeout(() => {
      try { fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.data)); fs.renameSync(this.file + '.tmp', this.file); } catch (_) { /* full disk */ }
    }, 500);
  }
}

class Store {
  constructor() {
    this.history = new JsonFile('history.json', { visits: [] });
    this.bookmarks = new JsonFile('bookmarks.json', { items: [] });
    this.stats = new JsonFile('stats.json', { ads: 0, trackers: 0, params: 0, since: Date.now() });
  }

  // First run: the Google Workspace apps on the bookmarks bar, opening in Wyatt's account.
  seedWorkspace() {
    const { WORKSPACE } = require('./util');
    if (this.bookmarks.isNew && !this.bookmarks.data.items.length) {
      this.bookmarks.data.items = WORKSPACE.map(([title, url]) => ({ url, title, icon: null, t: Date.now() }));
      this.bookmarks.save();
      return;
    }
    // 0.2–0.4 made these with the email in the path, which Google refuses: swap them for the plain links.
    const plain = Object.fromEntries(WORKSPACE);
    let fixed = 0;
    for (const b of this.bookmarks.data.items) {
      if (/google\.com\/.*\/u\/[^/]*%40/.test(b.url) && plain[b.title]) { b.url = plain[b.title]; fixed++; }
    }
    if (fixed) this.bookmarks.save();
  }

  iconFor(url) {
    let host = '';
    try { host = new URL(url).hostname; } catch (_) { return null; }
    const v = this.history.data.visits;
    for (let i = v.length - 1; i >= 0; i--) { try { if (v[i].icon && new URL(v[i].url).hostname === host) return v[i].icon; } catch (_) { /* skip */ } }
    return null;
  }

  visit(url, title, favicon) {
    if (!/^https?:/.test(url)) return;
    const v = this.history.data.visits;
    const last = v[v.length - 1];
    if (last && last.url === url) { last.title = title || last.title; last.t = Date.now(); if (favicon) last.icon = favicon; }
    else v.push({ url, title: title || url, t: Date.now(), icon: favicon || null });
    if (v.length > 5000) v.splice(0, v.length - 5000);
    this.history.save();
  }
  titled(url, title, favicon) {
    const v = this.history.data.visits;
    for (let i = v.length - 1; i >= Math.max(0, v.length - 20); i--) {
      if (v[i].url === url) { if (title) v[i].title = title; if (favicon) v[i].icon = favicon; this.history.save(); return; }
    }
  }
  searchHistory(q = '', limit = 100) {
    q = String(q).toLowerCase();
    const out = [];
    const v = this.history.data.visits;
    for (let i = v.length - 1; i >= 0 && out.length < limit; i--) {
      const x = v[i];
      if (q && !x.url.toLowerCase().includes(q) && !String(x.title).toLowerCase().includes(q)) continue;
      out.push(x);
    }
    return out;
  }
  deleteHistory(match) {
    if (match === 'all') this.history.data.visits = [];
    else this.history.data.visits = this.history.data.visits.filter((x) => !(x.url === match.url && x.t === match.t));
    this.history.save();
  }
  topSites(n = 8) {
    const count = new Map();
    for (const x of this.history.data.visits) {
      let host;
      try { host = new URL(x.url).origin; } catch (_) { continue; }
      const c = count.get(host) || { url: host + '/', title: x.title, icon: x.icon, n: 0 };
      c.n++; if (x.icon) c.icon = x.icon; if (new URL(x.url).pathname === '/') c.title = x.title;
      count.set(host, c);
    }
    return [...count.values()].sort((a, b) => b.n - a.n).slice(0, n);
  }

  isBookmarked(url) { return this.bookmarks.data.items.some((b) => b.url === url); }
  toggleBookmark(url, title, icon) {
    const items = this.bookmarks.data.items;
    const i = items.findIndex((b) => b.url === url);
    if (i >= 0) items.splice(i, 1); else items.push({ url, title: title || url, icon: icon || null, t: Date.now() });
    this.bookmarks.save();
    return i < 0;
  }
  removeBookmark(url) { this.bookmarks.data.items = this.bookmarks.data.items.filter((b) => b.url !== url); this.bookmarks.save(); }
  renameBookmark(url, title) { const b = this.bookmarks.data.items.find((x) => x.url === url); if (b) { b.title = title; this.bookmarks.save(); } }

  suggest(q, limit = 8) {
    q = String(q || '').toLowerCase().trim();
    if (!q) return [];
    const out = []; const seen = new Set();
    const add = (x, kind) => { if (seen.has(x.url) || out.length >= limit) return; seen.add(x.url); out.push({ url: x.url, title: x.title, icon: x.icon, kind }); };
    for (const b of this.bookmarks.data.items) if (b.url.toLowerCase().includes(q) || String(b.title).toLowerCase().includes(q)) add(b, 'bookmark');
    const v = this.history.data.visits;
    for (let i = v.length - 1; i >= 0 && out.length < limit; i--) {
      const x = v[i];
      if (x.url.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').startsWith(q) || String(x.title).toLowerCase().includes(q)) add(x, 'history');
    }
    return out;
  }

  count(kind, n = 1) { this.stats.data[kind] = (this.stats.data[kind] || 0) + n; this.stats.save(); }
  lifetime() {
    const s = this.stats.data;
    const blocked = (s.ads || 0) + (s.trackers || 0);
    // Estimates (as Brave does): ~50 ms of loading and ~30 KB of data per blocked request.
    return { ads: s.ads || 0, trackers: s.trackers || 0, blocked, paramsStripped: s.params || 0,
      secondsSaved: Math.round(blocked * 0.05), bytesSaved: blocked * 30 * 1024, since: s.since };
  }
}

module.exports = { Store };
