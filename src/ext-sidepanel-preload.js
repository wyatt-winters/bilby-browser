'use strict';
// chrome.sidePanel for extensions in Wyatt's copy. Electron has no side panel, so extensions built around one
// (Claude, and others) threw on chrome.sidePanel.* and their toolbar button did nothing. This adds the API:
// open/setOptions reach Bilby's own side panel; setPanelBehavior/getOptions/getPanelBehavior answer locally.
const { contextBridge, ipcRenderer } = require('electron');

const isWorker = process.type === 'service-worker';
if (isWorker || location.href.startsWith('chrome-extension://')) {
  const send = (cmd, arg) => {
    // Pages can reach the browser; a service worker can't open a panel itself (Chrome needs a click for that too).
    if (!isWorker) { try { ipcRenderer.send('bilby-sidepanel', cmd, arg || {}); } catch (_) { /* gone */ } }
  };
  try { contextBridge.exposeInMainWorld('__bilbySidePanel', { send }); } catch (_) { /* not available here */ }
  const install = () => {
    const c = globalThis.chrome;
    if (!c || c.sidePanel) return;
    let manifest = {};
    try { manifest = c.runtime && c.runtime.getManifest ? c.runtime.getManifest() : {}; } catch (_) { /* none */ }
    const bridge = globalThis.__bilbySidePanel || { send: () => {} };
    let options = { enabled: true, path: (manifest.side_panel && manifest.side_panel.default_path) || undefined };
    let behavior = { openPanelOnActionClick: !!options.path };
    const done = (cb, v) => { if (typeof cb === 'function') { try { cb(v); } catch (_) { /* theirs */ } } return Promise.resolve(v); };
    c.sidePanel = {
      setPanelBehavior: (b, cb) => { behavior = { ...behavior, ...(b || {}) }; return done(cb); },
      getPanelBehavior: (cb) => done(cb, behavior),
      setOptions: (o, cb) => {
        options = { ...options, ...(o || {}) };
        if (o && o.path) bridge.send('setOptions', { path: o.path, enabled: o.enabled !== false });
        return done(cb);
      },
      getOptions: (_q, cb) => done(typeof _q === 'function' ? _q : cb, options),
      open: (_o, cb) => { bridge.send('open', { path: options.path }); return done(cb); },
      onOpened: { addListener() {}, removeListener() {}, hasListener() { return false; } },
      onClosed: { addListener() {}, removeListener() {}, hasListener() { return false; } },
    };
  };
  try {
    if ('executeInMainWorld' in contextBridge) contextBridge.executeInMainWorld({ func: install });
    else if (!isWorker) require('electron').webFrame.executeJavaScript(`(${install})()`);
  } catch (_) { /* leave the extension as it was */ }
}
