'use strict';
function sanitizeProfile(p) { return String(p).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40) || 'muse'; }
// Addresses as the agent or Wyatt type them: "example.com/x" -> https, anything else -> a DuckDuckGo search.
const ENGINES = [
  { id: 'duckduckgo', name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s' },
  { id: 'brave', name: 'Brave Search', url: 'https://search.brave.com/search?q=%s' },
  { id: 'startpage', name: 'Startpage', url: 'https://www.startpage.com/do/search?q=%s' },
  { id: 'google', name: 'Google', url: 'https://www.google.com/search?q=%s' },
];
// Google Workspace shortcuts. Plain links: each profile opens the Google account signed in to it.
// (Putting the email in the path, /u/name%40domain/, is refused by Google.)
const WORKSPACE = [
  ['Gmail', 'https://mail.google.com/mail/'], ['Calendar', 'https://calendar.google.com/calendar/r'],
  ['Drive', 'https://drive.google.com/drive/my-drive'], ['Docs', 'https://docs.google.com/document/'],
  ['Sheets', 'https://docs.google.com/spreadsheets/'], ['Meet', 'https://meet.google.com/'],
];
function engine(id) { return ENGINES.find((e) => e.id === id) || ENGINES[0]; }
function normalizeUrl(u, engineId) {
  u = String(u || '').trim();
  if (!u || u === 'about:blank') return 'about:blank';
  if (/^(https?|file|data|about|bilby):/i.test(u)) return u;
  if (/^localhost(:\d+)?(\/|$)/.test(u)) return 'http://' + u;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(u)) return 'https://' + u;
  return engine(engineId).url.replace('%s', encodeURIComponent(u));
}
module.exports = { sanitizeProfile, normalizeUrl, ENGINES, engine, WORKSPACE };
