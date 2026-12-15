// Bilby's new tab page in Chromium: clock, greeting, search (your default search engine), Google Workspace
// shortcuts and your most-visited sites. Nothing leaves the browser.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function tick() {
  const d = new Date();
  $('clock').textContent = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M$/i, '');
  const h = d.getHours();
  $('hello').textContent = `Good ${h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening'}, Wyatt`;
}
tick(); setInterval(tick, 10000);
$('f').onsubmit = (e) => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (!q) return;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(q) || /^[^\s]+\.[a-z]{2,}(\/\S*)?$/i.test(q)) location.href = /:\/\//.test(q) ? q : 'https://' + q;
  else chrome.search.query({ text: q, disposition: 'CURRENT_TAB' });
};
const WS = [['Gmail', 'https://mail.google.com/mail/', '#ea4335'], ['Calendar', 'https://calendar.google.com/calendar/r', '#4285f4'],
  ['Drive', 'https://drive.google.com/drive/my-drive', '#34a853'], ['Docs', 'https://docs.google.com/document/', '#4285f4'],
  ['Sheets', 'https://docs.google.com/spreadsheets/', '#0f9d58'], ['Meet', 'https://meet.google.com/', '#00897b']];
const fav = (u) => `chrome-extension://${chrome.runtime.id}/_favicon/?pageUrl=${encodeURIComponent(u)}&size=32`;
$('ws').innerHTML = WS.map(([n, u, c]) => `<a href="${u}"><i style="background:${c}">${n[0]}</i>${n}</a>`).join('');
chrome.topSites.get((list) => {
  $('tiles').innerHTML = (list || []).slice(0, 8).map((s) => `<a class="tile" href="${esc(s.url)}" title="${esc(s.url)}">
    <span class="ic"><img src="${fav(s.url)}" alt=""></span><span>${esc(s.title || new URL(s.url).hostname)}</span></a>`).join('');
});
