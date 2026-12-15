const $ = (id) => document.getElementById(id);
(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let host = ''; try { host = new URL(tab.url).hostname; } catch {}
  const web = /^https?:/.test(tab?.url || '');
  $('site').textContent = web ? host : 'Shields work on websites.';
  const { shieldsOff = [] } = await chrome.storage.local.get('shieldsOff');
  let on = !shieldsOff.includes(host);
  const draw = () => { $('sw').classList.toggle('on', on); $('hint').textContent = on ? '' : 'Shields are off for this site. Reload to apply.'; };
  draw(); $('sw').disabled = !web;
  $('sw').onclick = async () => {
    on = !on; draw();
    await chrome.runtime.sendMessage({ type: 'shields', host, on });
    chrome.tabs.reload(tab.id);
  };
  const k = 'blocked:' + tab.id;
  const hosts = (await chrome.storage.session.get(k))[k] || {};
  const rows = Object.entries(hosts).sort((a, b) => b[1] - a[1]);
  const { rulesMatchedInfo: matchedRules = [] } = await chrome.declarativeNetRequest.getMatchedRules({ tabId: tab.id }).catch(() => ({}));
  $('count').textContent = Math.max(matchedRules.length, rows.reduce((s, r) => s + r[1], 0));
  for (const [h, n] of rows.slice(0, 30)) { const li = document.createElement('li'); li.innerHTML = '<span></span><span></span>'; li.children[0].textContent = h; li.children[1].textContent = n; $('list').appendChild(li); }
  $('open').onclick = async () => { await chrome.sidePanel.open({ windowId: tab.windowId }); window.close(); };
})();
