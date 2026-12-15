'use strict';
// The window's own toolbar (local file, not a web page). Talks to the main process only.
const { contextBridge, ipcRenderer } = require('electron');
function key(e) {                       // keyboard event -> "ctrl+shift+t" style name
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  return [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift', k].filter(Boolean).join('+');
}
contextBridge.exposeInMainWorld('bilby', {
  on: (ch, fn) => ipcRenderer.on(ch, (_e, a) => fn(a)),
  send: (cmd, arg) => ipcRenderer.send('ui', cmd, arg),
  invoke: (cmd, arg) => ipcRenderer.invoke('ui-ask', cmd, arg),
  key: (e) => key({ key: e.key, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey }),
});

// Wyatt's own copy: the extension buttons (<browser-action-list>) next to the address bar.
if (process.argv.includes('--bilby-mine')) {
  try {
    require('electron-chrome-extensions/browser-action').injectBrowserAction();
    const part = (process.argv.find((a) => a.startsWith('--bilby-partition=')) || '').split('=')[1] || '';
    contextBridge.exposeInMainWorld('bilbyExt', { partition: part });
  } catch (e) { console.error('extension buttons unavailable: ' + e.message); }
}
