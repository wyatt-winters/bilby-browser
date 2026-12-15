'use strict';
function sanitizeProfile(p) { return String(p).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40) || 'muse'; }
// Addresses as the agent or Wyatt type them: "example.com/x" -> https, anything else -> a DuckDuckGo search.
function normalizeUrl(u) {
  u = String(u || '').trim();
  if (!u || u === 'about:blank') return 'about:blank';
  if (/^(https?|file|data|about):/i.test(u)) return u;
  if (/^localhost(:\d+)?(\/|$)/.test(u)) return 'http://' + u;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(u)) return 'https://' + u;
  return 'https://duckduckgo.com/?q=' + encodeURIComponent(u);
}
module.exports = { sanitizeProfile, normalizeUrl };
