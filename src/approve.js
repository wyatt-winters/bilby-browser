'use strict';
// Allow / Deny popups for Wyatt. They only ever appear in the window; the API can't answer them.
// No answer in 2 minutes = Deny. "Allow for this site today" lasts until 4 AM.
const fs = require('fs');
const { dialog } = require('electron');
const { paths, settings } = require('./config');

const TIMEOUT_MS = 120000;
const TITLES = {
  money: 'Bilby wants to spend money or place an order',
  destructive: 'Bilby wants to delete or close something',
  send: 'Bilby wants to send or share as you',
  downloads: 'Bilby wants to download a file',
  permissions: 'A site is asking for a permission',
  vault: 'Bilby wants to sign in with a saved password',
  evalMainWorld: 'Bilby wants to run code inside the page',
};

function dayKey() {
  const d = new Date(Date.now() - 4 * 3600 * 1000);   // the "day" ends at 4 AM
  return d.toISOString().slice(0, 10);
}
function readPasses() {
  try {
    const p = JSON.parse(fs.readFileSync(paths.daypass, 'utf8'));
    return p.day === dayKey() ? p : { day: dayKey(), sites: {} };
  } catch (_) { return { day: dayKey(), sites: {} }; }
}
function hasPass(kind, site) {
  const p = readPasses();
  return !!(site && p.sites[`${kind}:${site}`]);
}
function addPass(kind, site) {
  const p = readPasses();
  p.sites[`${kind}:${site}`] = Date.now();
  fs.writeFileSync(paths.daypass, JSON.stringify(p));
}

class Approvals {
  constructor(getWindow, onChange = () => {}) {
    this.getWindow = getWindow;
    this.onChange = onChange;
    this.pending = null;
    this.queue = Promise.resolve();
  }

  policy(kind) { return (settings().approvals || {})[kind] || 'ask'; }

  // Resolves {allowed, how}. One popup at a time.
  ask(kind, site, detail) {
    const pol = this.policy(kind);
    if (pol === 'allow') return Promise.resolve({ allowed: true, how: 'setting' });
    if (pol === 'deny') return Promise.resolve({ allowed: false, how: 'setting' });
    if (hasPass(kind, site)) return Promise.resolve({ allowed: true, how: 'allowed for this site today' });
    const run = async () => {
      const win = this.getWindow();
      if (!win || win.isDestroyed()) return { allowed: false, how: 'no window to ask in' };
      this.pending = { kind, site, detail, since: Date.now() };
      this.onChange(this.pending);
      if (!win.isVisible()) win.show();
      win.focus();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
      try {
        const r = await dialog.showMessageBox(win, {
          type: 'question', title: 'Bilby Browser', message: TITLES[kind] || 'Bilby needs your OK',
          detail: `${site ? site + '\n\n' : ''}${detail || ''}\n\nNo answer in 2 minutes counts as Deny.`,
          buttons: ['Deny', 'Allow', 'Allow for this site today'], defaultId: 0, cancelId: 0, noLink: true, signal: ac.signal,
        });
        if (r.response === 2 && site) addPass(kind, site);
        const allowed = r.response === 1 || r.response === 2;
        return { allowed, how: ac.signal.aborted ? 'timed out' : allowed ? 'Wyatt allowed it' : 'Wyatt denied it' };
      } catch (_) {
        return { allowed: false, how: 'timed out' };
      } finally {
        clearTimeout(timer);
        this.pending = null;
        this.onChange(null);
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
}

module.exports = { Approvals, dayKey };
