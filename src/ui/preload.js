'use strict';
// The window's own top strip (tabs, address, who's driving). Not a web page: local file only.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bilby', {
  on: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
  send: (cmd, arg) => ipcRenderer.send('ui', cmd, arg),
});
