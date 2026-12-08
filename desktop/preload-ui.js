const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bui', {
  send: m => ipcRenderer.send('ui', m),
  onState: cb => ipcRenderer.on('state', (e, s) => cb(s)),
});
