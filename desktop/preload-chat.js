// Мост «страница чата ↔ приложение». Доступен только самому сайту AKKAIYN.
const { contextBridge, ipcRenderer } = require('electron');

const ALLOWED = ['https://akkaiyn-ai.onrender.com', 'http://localhost:8000', 'http://127.0.0.1:8000'];
if (ALLOWED.includes(location.origin)) {
  contextBridge.exposeInMainWorld('akkaiynDesktop', {
    version: '1.0.0',
    browser: open => ipcRenderer.send('chat', { action: 'browser', open }),
    setAgent: (server, key) => ipcRenderer.send('chat', { action: 'agent', server, key }),
    onBrowserOpen: cb => ipcRenderer.on('browser-open', (e, v) => cb(!!v)),
    googleLogin: () => ipcRenderer.send('chat', { action: 'google' }),
    onUpdateReady: cb => { ipcRenderer.on('update-ready', (e, v) => cb(v)); ipcRenderer.send('update', 'ask'); },
    installUpdate: () => ipcRenderer.send('update', 'install'),
  });
}
