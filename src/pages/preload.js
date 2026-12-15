'use strict';
// Gives Bilby's own pages (bilby://…) their data. Web pages never get this: it checks the page's scheme here,
// and the main process checks the sender's URL again.
const { contextBridge, ipcRenderer } = require('electron');
if (location.protocol === 'bilby:') {
  contextBridge.exposeInMainWorld('bilbyPage', { ask: (cmd, arg) => ipcRenderer.invoke('page-ask', cmd, arg) });
}
