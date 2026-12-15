// Bilby: sidebar, web apps, workspaces and Shields for Wyatt's Chromium.
const DEFAULT_SPACES = [
  { id: 'saddle', name: 'Saddle Up AI', color: '#E0A84B', tabs: [] },
  { id: 'winters', name: 'Winters & Winters', color: '#5FA8D3', tabs: [] },
  { id: 'c218', name: '218 Collective', color: '#C77DFF', tabs: [] },
  { id: 'personal', name: 'Personal', color: '#7BC47F', tabs: [] },
];
const ALLOW_BASE = 1000; // dynamic "Shields off" rules start here

chrome.runtime.onInstalled.addListener(async () => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: true });
  chrome.action.setBadgeBackgroundColor({ color: '#E0A84B' });
  const s = await chrome.storage.local.get(['spaces', 'current']);
  if (!s.spaces) await chrome.storage.local.set({ spaces: DEFAULT_SPACES, current: 'saddle' });
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'ask-muse', title: 'Ask Muse about this page', contexts: ['page', 'selection'] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'ask-muse' || !tab) return;
  chrome.sidePanel.open({ windowId: tab.windowId });
  if (info.selectionText) chrome.storage.session.set({ draft: info.selectionText.slice(0, 2000) });
});

chrome.commands.onCommand.addListener((cmd, tab) => {
  if (cmd === 'open-bilby' && tab) chrome.sidePanel.open({ windowId: tab.windowId });
});

// ---- Shields: what got blocked on each tab ----
let chain = Promise.resolve(); // one write at a time, so no blocked request is lost
chrome.declarativeNetRequest.onRuleMatchedDebug?.addListener((m) => {
  const t = m.request.tabId;
  if (t < 0 || m.rule.rulesetId !== 'trackers') return;
  let host = '';
  try { host = new URL(m.request.url).hostname; } catch { return; }
  const k = 'blocked:' + t;
  chain = chain.then(async () => {
    const cur = (await chrome.storage.session.get(k))[k] || {};
    cur[host] = (cur[host] || 0) + 1;
    await chrome.storage.session.set({ [k]: cur });
  }).catch(() => {});
});
chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  if (d.frameId === 0) chain = chain.then(() => chrome.storage.session.remove('blocked:' + d.tabId)).catch(() => {});
});
chrome.tabs.onUpdated.addListener(() => {
  saveSoon();
});
chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(['blocked:' + tabId, 'read:' + tabId]);
  saveSoon();
});

async function shieldsOff() { return (await chrome.storage.local.get('shieldsOff')).shieldsOff || []; }
async function applyShields() {
  const off = await shieldsOff();
  const old = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: old.map((r) => r.id),
    addRules: off.map((host, i) => ({
      id: ALLOW_BASE + i, priority: 10, action: { type: 'allowAllRequests' },
      condition: { requestDomains: [host], resourceTypes: ['main_frame', 'sub_frame'] },
    })),
  });
}
async function setShields(host, on) {
  let off = await shieldsOff();
  off = off.filter((h) => h !== host);
  if (!on) off.push(host);
  await chrome.storage.local.set({ shieldsOff: off });
  await applyShields();
}

// ---- Workspaces ----
const keep = (u) => u && !/^chrome:\/\/(newtab|new-tab-page)/.test(u) && u !== 'about:blank';
async function spaces() { return chrome.storage.local.get(['spaces', 'current']); }
let saveTimer = null;
function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveCurrent, 1500); }
let switching = false;
async function saveCurrent(windowId) {
  if (switching) return;
  const { spaces: list, current } = await spaces();
  if (!list) return;
  const win = windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null))?.id;
  if (win == null) return;
  const tabs = await chrome.tabs.query({ windowId: win, pinned: false });
  const sp = list.find((s) => s.id === current);
  if (!sp) return;
  sp.tabs = tabs.map((t) => t.pendingUrl || t.url).filter(keep);
  await chrome.storage.local.set({ spaces: list });
}
async function switchSpace(id, windowId) {
  const { spaces: list, current } = await spaces();
  const target = list.find((s) => s.id === id);
  if (!target || id === current) return;
  await saveCurrent(windowId);
  switching = true;
  try {
    const old = await chrome.tabs.query({ windowId, pinned: false });
    const urls = target.tabs.length ? target.tabs : ['chrome://newtab/'];
    for (let i = 0; i < urls.length; i++) await chrome.tabs.create({ windowId, url: urls[i], active: i === 0 });
    if (old.length) await chrome.tabs.remove(old.map((t) => t.id));
    await chrome.storage.local.set({ current: id });
  } finally { switching = false; }
}

// ---- Web apps: slim windows docked at the right edge of the browser ----
const APPS = {
  gmail: 'https://mail.google.com/', calendar: 'https://calendar.google.com/', drive: 'https://drive.google.com/',
  slack: 'https://app.slack.com/client', whatsapp: 'https://web.whatsapp.com/', ghl: 'https://app.gohighlevel.com/',
};
async function openApp(id, windowId) {
  const url = APPS[id];
  if (!url) return;
  const k = 'appwin:' + id;
  const known = (await chrome.storage.session.get(k))[k];
  if (known != null) {
    const w = await chrome.windows.get(known).catch(() => null);
    if (w) return chrome.windows.update(known, { focused: true });
  }
  const main = await chrome.windows.get(windowId);
  const width = 460;
  const w = await chrome.windows.create({
    url, type: 'popup', width, height: main.height,
    left: Math.max(0, main.left + main.width - width), top: main.top, focused: true,
  });
  chrome.storage.session.set({ [k]: w.id });
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    if (msg.type === 'shields') await setShields(msg.host, msg.on);
    else if (msg.type === 'switch-space') await switchSpace(msg.id, msg.windowId);
    else if (msg.type === 'open-app') await openApp(msg.id, msg.windowId);
    reply({ ok: true });
  })().catch((e) => reply({ ok: false, error: String(e) }));
  return true;
});
