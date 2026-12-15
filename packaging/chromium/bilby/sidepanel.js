const BRIDGE = 'http://127.0.0.1:8791';
const $ = (id) => document.getElementById(id);

// ---- view tabs ----
document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.id === b.dataset.v));
  if (b.dataset.v === 'spaces') drawSpaces();
});

async function activeTab() {
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return t;
}
async function windowId() { return (await chrome.windows.getCurrent()).id; }

// ---- Muse ----
function add(cls, text) {
  const d = document.createElement('div');
  d.className = 'msg ' + cls; d.textContent = text;
  $('log').appendChild(d); $('log').scrollTop = 1e9;
  return d;
}
async function health() {
  try {
    const r = await fetch(BRIDGE + '/health', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const h = await r.json();
    const ok = h.bilby_os && h.token;
    $('dot').className = 'dot ' + (ok ? 'ok' : 'bad');
    $('st').textContent = ok ? 'Muse is ready (Bilby OS)' : (h.token ? 'Bilby OS isn\'t running' : 'Bilby OS isn\'t set up yet');
  } catch {
    $('dot').className = 'dot bad';
    $('st').textContent = 'Muse bridge isn\'t running (reopen Bilby Browser)';
  }
}
const restricted = (u) => !u || !/^https?:|^file:/.test(u) || /^https:\/\/chromewebstore\.google\.com/.test(u);
const host = (u) => { try { return new URL(u).hostname; } catch { return ''; } };

// Ask once per tab (and again if the tab moves to another site) before Muse reads it.
function askRead(tab) {
  return new Promise((resolve) => {
    const box = $('askbox');
    box.innerHTML = '';
    const d = document.createElement('div'); d.className = 'ask';
    const p = document.createElement('div');
    p.textContent = `Let Muse read this tab (${host(tab.url)})? He'll see its text for this chat. He can't click or type here yet.`;
    const row = document.createElement('div'); row.className = 'row';
    const yes = document.createElement('button'); yes.className = 'primary'; yes.textContent = 'Allow for this tab';
    const no = document.createElement('button'); no.textContent = 'Not now';
    row.append(yes, no); d.append(p, row); box.appendChild(d);
    yes.onclick = async () => { await chrome.storage.session.set({ ['read:' + tab.id]: host(tab.url) }); box.innerHTML = ''; resolve(true); };
    no.onclick = () => { box.innerHTML = ''; resolve(false); };
  });
}
async function pageFor(tab) {
  if (restricted(tab.url)) return { skipped: 'Muse can\'t read browser pages like this one.' };
  const k = 'read:' + tab.id;
  const ok = (await chrome.storage.session.get(k))[k] === host(tab.url) || await askRead(tab);
  if (!ok) return { skipped: 'Sent without the page.' };
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => ({ title: document.title, url: location.href, text: (document.body?.innerText || '').slice(0, 40000) }),
  });
  return { page: res.result };
}

let busy = false;
async function send() {
  const text = $('q').value.trim();
  if (!text || busy) return;
  busy = true; $('send').disabled = true;
  add('me', text); $('q').value = '';
  try {
    let page = null;
    if ($('share').checked) {
      const tab = await activeTab();
      const r = tab ? await pageFor(tab) : { skipped: 'No tab open.' };
      if (r.skipped) add('note', r.skipped); else page = r.page;
    }
    const { cid } = await chrome.storage.local.get('cid');
    const thinking = add('note', 'Muse is thinking…');
    const r = await fetch(BRIDGE + '/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, conversation_id: cid || null, page }),
    });
    const out = await r.json().catch(() => ({}));
    thinking.remove();
    if (!r.ok) { add('note', out.error || 'Something went wrong.'); return; }
    if (out.conversation_id) await chrome.storage.local.set({ cid: out.conversation_id });
    add('muse', out.reply || '(no answer)');
  } catch {
    add('note', 'Couldn\'t reach Muse. Is Bilby OS running?');
  } finally { busy = false; $('send').disabled = false; health(); }
}
$('send').onclick = send;
$('q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
$('newchat').onclick = async () => { await chrome.storage.local.remove('cid'); $('log').innerHTML = ''; add('note', 'New chat.'); };
chrome.storage.session.get('draft').then(({ draft }) => { if (draft) { $('q').value = draft; chrome.storage.session.remove('draft'); } });
chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'session' && c.draft?.newValue) { $('q').value = c.draft.newValue; chrome.storage.session.remove('draft'); }
});

// ---- Apps ----
const APPS = [
  ['gmail', 'Gmail', '#EA4335'], ['calendar', 'Calendar', '#4285F4'], ['drive', 'Drive', '#34A853'],
  ['slack', 'Slack', '#611F69'], ['whatsapp', 'WhatsApp', '#25D366'], ['ghl', 'GoHighLevel', '#155EEF'],
];
for (const [id, name, color] of APPS) {
  const b = document.createElement('button'); b.className = 'app';
  b.innerHTML = `<span style="width:20px;height:20px;border-radius:5px;background:${color};display:inline-block"></span>`;
  b.append(name);
  b.onclick = async () => chrome.runtime.sendMessage({ type: 'open-app', id, windowId: await windowId() });
  $('appgrid').appendChild(b);
}

// ---- Spaces ----
async function drawSpaces() {
  const { spaces = [], current } = await chrome.storage.local.get(['spaces', 'current']);
  const list = $('spacelist'); list.innerHTML = '';
  for (const s of spaces) {
    const d = document.createElement('div'); d.className = 'space' + (s.id === current ? ' on' : '');
    const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = s.color;
    const nm = document.createElement('span'); nm.className = 'name'; nm.textContent = s.name;
    const n = document.createElement('span'); n.className = 'n';
    n.textContent = s.id === current ? 'open now' : `${s.tabs.length} tab${s.tabs.length === 1 ? '' : 's'}`;
    d.append(sw, nm, n);
    if (s.id !== current) {
      const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.title = 'Delete workspace';
      x.onclick = async (e) => {
        e.stopPropagation();
        if (s.tabs.length && !confirmInline(d, `Delete ${s.name} and its ${s.tabs.length} saved tabs?`)) return;
        const st = await chrome.storage.local.get('spaces');
        await chrome.storage.local.set({ spaces: st.spaces.filter((y) => y.id !== s.id) }); drawSpaces();
      };
      d.append(x);
      d.onclick = async () => { n.textContent = 'switching…'; await chrome.runtime.sendMessage({ type: 'switch-space', id: s.id, windowId: await windowId() }); drawSpaces(); };
    }
    list.appendChild(d);
  }
}
// A second click on ✕ within 4 s confirms (no pop-up dialogs).
function confirmInline(el, text) {
  if (el.dataset.armed) return true;
  el.dataset.armed = '1'; const n = el.querySelector('.n'); const old = n.textContent; n.textContent = 'click ✕ again to delete';
  setTimeout(() => { delete el.dataset.armed; n.textContent = old; }, 4000);
  return false;
}
$('addspace').onclick = async () => {
  const name = $('newspace').value.trim(); if (!name) return;
  const colors = ['#E0A84B', '#5FA8D3', '#C77DFF', '#7BC47F', '#E06C75', '#56B6C2'];
  const { spaces = [] } = await chrome.storage.local.get('spaces');
  spaces.push({ id: 's' + Date.now(), name, color: colors[spaces.length % colors.length], tabs: [] });
  await chrome.storage.local.set({ spaces }); $('newspace').value = ''; drawSpaces();
};

health(); setInterval(health, 30000);
