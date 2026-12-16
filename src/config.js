'use strict';
// Paths and settings. Everything lives in the user's home; nothing is written elsewhere.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOME = os.homedir();
// Two copies can run side by side:
//   Muse's ("muse", the default): runs on Muse's desk or hidden, has the control API, Bilby drives.
//   Wyatt's ("mine", started from the app menu): on his own screen, no API, his own sign-ins and extensions.
// Each keeps its own data, so they never share cookies. Wyatt's lives in a "mine" folder inside the same
// places, which Muse's file guard already keeps Muse out of.
// On a Mac or Windows PC there's only Wyatt's copy (Muse's agent copy lives on the Linux desk).
const MINE = process.env.BILBY_BROWSER_MODE === 'mine' || process.argv.includes('--mine') || process.platform === 'darwin' || process.platform === 'win32';
const BASE_DATA = process.env.BILBY_BROWSER_DATA || path.join(HOME, '.local/share/bilby-browser');
const BASE_CONF = process.env.BILBY_BROWSER_CONFIG || path.join(HOME, '.config/bilby-browser');
const DATA = MINE ? path.join(BASE_DATA, 'mine') : BASE_DATA;
const CONF = MINE ? path.join(BASE_CONF, 'mine') : BASE_CONF;
const FILES = process.env.BILBY_BROWSER_FILES || path.join(HOME, 'BilbyBrowser');

const paths = {
  data: DATA,
  conf: CONF,
  token: path.join(CONF, 'token'),
  settings: path.join(CONF, 'settings.json'),
  session: path.join(DATA, 'session.json'),
  lists: path.join(DATA, 'filter-lists'),
  engines: path.join(DATA, 'engines'),
  extensions: path.join(DATA, 'Extensions'),
  daypass: path.join(DATA, 'approvals-today.json'),
  downloads: MINE ? path.join(HOME, 'Downloads') : path.join(FILES, 'Downloads'),
  uploads: path.join(FILES, 'Uploads'),
  bundledLists: path.join(__dirname, '..', 'lists'),
};

const DEFAULT_LISTS = {
  ads: [
    'https://easylist.to/easylist/easylist.txt',
    'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt',
    'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/unbreak.txt',
  ],
  trackers: [
    'https://easylist.to/easylist/easyprivacy.txt',
    'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/privacy.txt',
    'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/unbreak.txt',
  ],
};

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8790,
  where: 'desk',          // launcher: 'desk' (Muse's desk if on, else hidden) | 'hidden' | 'screen'
  defaultProfile: MINE ? 'wyatt' : 'muse',
  startUrl: 'bilby://newtab',
  searchEngine: 'duckduckgo',
  titleBar: 'bilby',      // 'bilby' (no system title bar; tabs sit at the very top) | 'system'
  showBookmarks: 'newtab', // bookmarks bar: 'newtab' (only on the new tab page) | 'always' | 'never'
  sleepAfterMinutes: 10,
  humanInput: false,
  approvals: {           // "ask" | "allow" | "deny"
    money: 'ask',
    destructive: 'ask',
    send: 'ask',
    downloads: 'ask',      // (Wyatt's own downloads never ask)
    permissions: 'ask',
    vault: 'ask',
    evalMainWorld: 'ask',
  },
  blocking: {
    enabled: true,
    autoUpdate: true,
    customLists: [],      // extra list URLs, counted as "ads"
    allowlist: [],        // hostnames where blocking is off (checkout or login broke)
    thirdPartyCookies: 'block-trackers', // "block-trackers" | "block-all" | "allow"
    stripTrackingParams: true,
    cosmetic: true,
  },
  fingerprint: { normalize: true },
  workspace: {           // Google Workspace
    account: 'wyatt@winters-company.com',   // which Google account the shortcuts open
    notifications: true,  // Gmail, Calendar, Chat and Meet may show desktop notifications
  },
};

function mkdirs() {
  for (const d of [BASE_DATA, BASE_CONF, paths.data, paths.conf, paths.lists, paths.engines, paths.downloads, paths.uploads]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.chmodSync(paths.conf, 0o700);
  fs.chmodSync(BASE_CONF, 0o700);
  if (MINE) fs.chmodSync(paths.data, 0o700);
}

function merge(base, over) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object'
      ? merge(base[k], v) : v;
  }
  return out;
}

let cached = null;
function settings() {
  if (cached) return cached;
  let user = {};
  try { user = JSON.parse(fs.readFileSync(paths.settings, 'utf8')); } catch (_) { /* defaults */ }
  cached = merge(DEFAULTS, user);
  if (process.env.BILBY_BROWSER_PORT) cached.port = Number(process.env.BILBY_BROWSER_PORT);
  return cached;
}

function saveSettings(s) {
  cached = s;
  const tmp = paths.settings + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, paths.settings);
}

function token() {
  try {
    const t = fs.readFileSync(paths.token, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch (_) { /* make one */ }
  const t = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(paths.token, t + '\n', { mode: 0o600 });
  fs.chmodSync(paths.token, 0o600);
  return t;
}

// Muse's own copy's token and port (Wyatt's copy uses them when he connects Muse to it). Read only: never written here.
function museLink() {
  const conf = BASE_CONF;
  let token = '';
  try { token = fs.readFileSync(path.join(conf, 'token'), 'utf8').trim(); } catch (_) { /* Muse's copy never ran */ }
  let port = 8790;
  try { port = Number(JSON.parse(fs.readFileSync(path.join(conf, 'settings.json'), 'utf8')).port) || 8790; } catch (_) { /* default */ }
  return { token: token.length >= 32 ? token : '', port };
}

module.exports = { museLink, MINE, paths, settings, saveSettings, token, mkdirs, DEFAULT_LISTS, DEFAULTS };
