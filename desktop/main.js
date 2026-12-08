// AKKAIYN AI — приложение для Windows.
// Слева чат (сайт AKKAIYN), справа настоящий встроенный браузер с вкладками.
// ИИ управляет браузером через локальный адрес 127.0.0.1 (агент на ПК пересылает сюда команды browser_*),
// а компьютером — через встроенного агента (AKKAIYN-agent.exe), который запускается вместе с приложением.
const { app, BrowserWindow, WebContentsView, ipcMain, shell, Menu, nativeImage, session } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch (e) { /* в режиме разработки модуля может не быть */ }

const SERVER = process.env.AKKAIYN_SERVER || 'https://akkaiyn-ai.onrender.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0';
const UI_H = 84;               // высота панели вкладок и адреса
const TOKEN = crypto.randomBytes(24).toString('hex');
const DATA = app.getPath('userData');
const ICON = path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'agent'), 'icon-256.png');

if (!app.requestSingleInstanceLock()) { app.quit(); }

let win, chat, ui, agentProc = null, agentCfg = null, controlPort = 0;
let browserOpen = false, browserRatio = 0.55;
const tabs = [];               // {id, view}
let activeId = null, nextId = 1;

// ------------------------------------------------------------------ окно и раскладка
function layout() {
  if (!win) return;
  const [w, h] = win.getContentSize();
  const bw = browserOpen ? Math.round(w * browserRatio) : 0;
  chat.setBounds({ x: 0, y: 0, width: w - bw, height: h });
  ui.setBounds(browserOpen ? { x: w - bw, y: 0, width: bw, height: UI_H } : { x: 0, y: 0, width: 0, height: 0 });
  for (const t of tabs) {
    t.view.setVisible(browserOpen && t.id === activeId);
    if (browserOpen && t.id === activeId) t.view.setBounds({ x: w - bw, y: UI_H, width: bw, height: h - UI_H });
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 880, minWidth: 900, minHeight: 600, title: 'AKKAIYN AI',
    backgroundColor: '#08090d', icon: fs.existsSync(ICON) ? nativeImage.createFromPath(ICON) : undefined,
    autoHideMenuBar: true, show: true,
  });
  Menu.setApplicationMenu(null);

  chat = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'preload-chat.js'), contextIsolation: true, sandbox: true } });
  ui = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'preload-ui.js'), contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(chat);
  win.contentView.addChildView(ui);
  chat.webContents.loadURL(SERVER + '/?app=desktop');
  ui.webContents.loadFile(path.join(__dirname, 'ui.html'));

  // ссылки из чата — во встроенный браузер (кроме самого AKKAIYN)
  chat.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(SERVER)) return { action: 'allow' };
    openTab(url); setBrowser(true); return { action: 'deny' };
  });
  chat.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(SERVER) && !url.startsWith('https://accounts.google.com')) { e.preventDefault(); openTab(url); setBrowser(true); }
  });

  win.on('resize', layout);
  win.on('closed', () => { win = null; });
  layout();
}

function setBrowser(open) {
  browserOpen = !!open;
  if (browserOpen && !tabs.length) openTab('https://www.google.com');
  layout(); pushState();
  if (chat) chat.webContents.send('browser-open', browserOpen);
}

// ------------------------------------------------------------------ вкладки
function active() { return tabs.find(t => t.id === activeId) || null; }

function normalize(u) {
  u = String(u || '').trim();
  if (!u) return 'https://www.google.com';
  if (/^(https?:|about:|file:)/i.test(u)) return u;
  if (/^[^\s]+\.[^\s]{2,}$/.test(u)) return 'https://' + u;
  return 'https://www.google.com/search?q=' + encodeURIComponent(u);
}

function openTab(url) {
  const view = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true, partition: 'persist:browser' } });
  const t = { id: nextId++, view };
  view.webContents.setUserAgent(UA);
  view.webContents.setWindowOpenHandler(({ url: u }) => { openTab(u); return { action: 'deny' }; });
  for (const ev of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) {
    view.webContents.on(ev, pushState);
  }
  win.contentView.addChildView(view);
  tabs.push(t); activeId = t.id;
  view.webContents.loadURL(normalize(url));
  layout(); pushState();
  return t;
}

function switchTab(id) { if (tabs.some(t => t.id === id)) { activeId = id; layout(); pushState(); } }

function closeTab(id) {
  const i = tabs.findIndex(t => t.id === id);
  if (i < 0) return;
  const [t] = tabs.splice(i, 1);
  win.contentView.removeChildView(t.view);
  t.view.webContents.close();
  if (activeId === id) activeId = tabs.length ? tabs[Math.max(0, i - 1)].id : null;
  if (!tabs.length) setBrowser(false);
  layout(); pushState();
}

function tabInfo() {
  return tabs.map((t, i) => ({ i: i + 1, id: t.id, title: t.view.webContents.getTitle() || t.view.webContents.getURL(),
    url: t.view.webContents.getURL(), active: t.id === activeId, loading: t.view.webContents.isLoading() }));
}

function pushState() {
  if (!ui) return;
  const a = active();
  ui.webContents.send('state', { tabs: tabInfo(), url: a ? a.view.webContents.getURL() : '',
    canBack: a ? a.view.webContents.navigationHistory.canGoBack() : false,
    canForward: a ? a.view.webContents.navigationHistory.canGoForward() : false });
}

ipcMain.on('ui', (e, m) => {
  const a = active();
  if (m.action === 'navigate') { if (a) a.view.webContents.loadURL(normalize(m.url)); else openTab(m.url); }
  else if (m.action === 'back' && a) a.view.webContents.navigationHistory.goBack();
  else if (m.action === 'forward' && a) a.view.webContents.navigationHistory.goForward();
  else if (m.action === 'reload' && a) a.view.webContents.reload();
  else if (m.action === 'new') openTab(m.url || 'https://www.google.com');
  else if (m.action === 'switch') switchTab(m.id);
  else if (m.action === 'close') closeTab(m.id);
  else if (m.action === 'hide') setBrowser(false);
  else if (m.action === 'external' && a) shell.openExternal(a.view.webContents.getURL());
  else if (m.action === 'ratio') { browserRatio = Math.min(0.75, Math.max(0.3, m.value)); layout(); }
});

// сообщения от страницы чата
ipcMain.on('chat', (e, m) => {
  if (e.sender !== chat.webContents) return;
  if (m.action === 'browser') setBrowser(m.open === undefined ? !browserOpen : m.open);
  if (m.action === 'agent' && m.key && m.server) startAgent({ server: m.server, token: m.key });
  if (m.action === 'google') browserLogin();
});

// Вход через Google: Google запрещает входить во встроенных окнах, поэтому — через обычный браузер.
let loginTimer = null;
async function browserLogin() {
  try {
    const r = await fetch(SERVER + '/api/desktop-login/start', { method: 'POST' });
    const { code, url } = await r.json();
    await shell.openExternal(url);
    clearInterval(loginTimer);
    const t0 = Date.now();
    loginTimer = setInterval(async () => {
      if (Date.now() - t0 > 10 * 60 * 1000) { clearInterval(loginTimer); return; }
      try {
        const p = await (await fetch(SERVER + '/api/desktop-login/poll?code=' + encodeURIComponent(code))).json();
        if (p.ready && p.token) {
          clearInterval(loginTimer);
          await chat.webContents.executeJavaScript(`localStorage.setItem('akk_session', ${JSON.stringify(p.token)}); location.reload()`);
          if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
        }
      } catch (e) { /* сервер просыпается — пробуем дальше */ }
    }, 2000);
  } catch (e) {
    chat.webContents.executeJavaScript(`toast && toast('Не удалось начать вход: сервер не отвечает, попробуй через минуту')`).catch(() => {});
  }
}

// ------------------------------------------------------------------ инструменты ИИ для браузера
const READ_JS = `(() => {
  document.querySelectorAll('[data-akk]').forEach(e => e.removeAttribute('data-akk'));
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[contenteditable=true],summary';
  const out = []; let n = 0;
  for (const e of document.querySelectorAll(sel)) {
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const s = getComputedStyle(e);
    if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue;
    if (r.bottom < -innerHeight || r.top > innerHeight * 3) continue;
    n++; e.setAttribute('data-akk', n);
    const label = (e.getAttribute('aria-label') || e.innerText || e.value || e.placeholder || e.title || e.name || e.alt || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
    const kind = e.tagName.toLowerCase() + (e.type && e.tagName !== 'BUTTON' ? ':' + e.type : '');
    out.push('[' + n + '] ' + kind + ' "' + label + '"' + (r.top > innerHeight ? ' (ниже, прокрути)' : r.bottom < 0 ? ' (выше)' : ''));
    if (n >= 150) break;
  }
  const text = (document.body ? document.body.innerText : '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').slice(0, 6000);
  return {url: location.href, title: document.title, elements: out.join('\\n'), text};
})()`;
const POINT_JS = n => `(() => { const e = document.querySelector('[data-akk="${n}"]'); if (!e) return null;
  e.scrollIntoView({block: 'center', inline: 'center'}); const r = e.getBoundingClientRect();
  return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)}; })()`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitLoad(wc, ms = 12000) { const t0 = Date.now(); while (wc.isLoading() && Date.now() - t0 < ms) await sleep(200); await sleep(350); }

function withTimeout(p, ms, what) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ': страница не ответила за ' + ms / 1000 + ' с')), ms))]);
}
const js = (wc, code) => withTimeout(wc.executeJavaScript(code), 15000, 'Скрипт');

async function shot(wc) {
  try {
    let img = await withTimeout(wc.capturePage(), 8000, 'Снимок');
    if (img.isEmpty()) throw new Error('пустой снимок');
    if (img.getSize().width > 1100) img = img.resize({ width: 1100, quality: 'good' });
    return img.toJPEG(65).toString('base64');
  } catch (e) {
    try {  // запасной путь: снимок через DevTools
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      const r = await withTimeout(wc.debugger.sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 60 }), 8000, 'Снимок');
      return r.data;
    } catch (e2) { return null; }
  }
}

async function result(text) {
  const a = active();
  const info = tabInfo();
  const cur = info.find(t => t.active) || { title: '', url: '' };
  const head = '@@BROWSER ' + JSON.stringify({ url: cur.url, title: cur.title, tabs: info.map(({ i, title, url, active }) => ({ i, title, url, active })) });
  return { ok: true, result: head + '\n' + text, image: a ? await shot(a.view.webContents) : null };
}

async function click(wc, x, y) {
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
}

async function point(wc, ref) {
  const p = await js(wc, POINT_JS(parseInt(ref, 10)));
  if (!p) throw new Error(`Элемент [${ref}] не найден — сначала вызови browser_read, номера меняются после перехода`);
  await sleep(250);
  return p;
}

async function tool(name, a) {
  if (!browserOpen) setBrowser(true);
  if (name === 'browser_open') {
    if (a.new_tab || !active()) openTab(a.url); else active().view.webContents.loadURL(normalize(a.url));
    await waitLoad(active().view.webContents);
    return result(`Открыто: ${active().view.webContents.getTitle()} — ${active().view.webContents.getURL()}\nЧтобы увидеть текст и кнопки страницы — browser_read.`);
  }
  if (name === 'browser_tabs') return result('Вкладки:\n' + tabInfo().map(t => `${t.active ? '→' : ' '} ${t.i}. ${t.title} — ${t.url}`).join('\n'));
  if (name === 'browser_switch') {
    const t = tabs[parseInt(a.index, 10) - 1]; if (!t) throw new Error(`Нет вкладки №${a.index}. Открыто: ${tabs.length}`);
    switchTab(t.id); return result(`Переключился на вкладку ${a.index}`);
  }
  if (name === 'browser_close') {
    const t = a.index ? tabs[parseInt(a.index, 10) - 1] : active(); if (t) closeTab(t.id);
    return result('Вкладка закрыта');
  }
  const t = active() || openTab('https://www.google.com');
  const wc = t.view.webContents;
  if (name === 'browser_read') {
    const r = await js(wc, READ_JS);
    return result(`Страница: ${r.title} — ${r.url}\n\nЭлементы (номер для browser_click/browser_type):\n${r.elements || 'нет'}\n\nТекст страницы:\n${r.text}`);
  }
  if (name === 'browser_click') {
    const p = await point(wc, a.ref); const before = wc.getURL();
    await click(wc, p.x, p.y); await sleep(800);
    if (wc.getURL() !== before || wc.isLoading()) await waitLoad(wc);
    return result(`Нажал [${a.ref}]. Сейчас: ${wc.getTitle()} — ${wc.getURL()}`);
  }
  if (name === 'browser_type') {
    const p = await point(wc, a.ref); await click(wc, p.x, p.y);
    if (a.clear !== false) await js(wc, `(() => { const e = document.querySelector('[data-akk="${parseInt(a.ref, 10)}"]'); if (e && 'value' in e) { e.value = ''; e.dispatchEvent(new Event('input', {bubbles: true})) } })()`);
    await withTimeout(wc.insertText(String(a.text || '')), 10000, 'Ввод');
    if (a.enter) { wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' }); wc.sendInputEvent({ type: 'char', keyCode: '\r' }); wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' }); await sleep(900); await waitLoad(wc); }
    return result(`Ввёл текст в [${a.ref}]` + (a.enter ? ' и нажал Enter' : ''));
  }
  if (name === 'browser_scroll') {
    const [w, h] = await js(wc, '[innerWidth, innerHeight]');
    wc.sendInputEvent({ type: 'mouseWheel', x: Math.round(w / 2), y: Math.round(h / 2), deltaX: 0, deltaY: (parseInt(a.amount, 10) || -5) * 120 });
    await sleep(500); return result('Прокрутил');
  }
  if (name === 'browser_back') { wc.navigationHistory.goBack(); await sleep(800); await waitLoad(wc); return result(`Назад: ${wc.getTitle()} — ${wc.getURL()}`); }
  if (name === 'browser_screenshot') return result(`Снимок вкладки: ${wc.getTitle()} — ${wc.getURL()}`);
  if (name === 'browser_ui') return result('ok');  // в приложении пользователь кликает в настоящем браузере сам
  throw new Error('Неизвестный инструмент браузера: ' + name);
}

function startControlServer() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/tool' || req.headers['x-akkaiyn-token'] !== TOKEN) { res.writeHead(403); res.end(); return; }
      let body = '';
      req.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
      req.on('end', async () => {
        let out;
        try { const m = JSON.parse(body); out = await tool(m.tool, m.args || {}); }
        catch (err) { out = { ok: false, result: String(err && err.message || err) }; }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
      });
    });
    srv.listen(0, '127.0.0.1', () => { controlPort = srv.address().port; if (process.env.AKKAIYN_DEBUG) console.log('CONTROL', controlPort, TOKEN); resolve(); });
  });
}

// ------------------------------------------------------------------ встроенный агент (управление ПК)
function agentExe() {
  const p = app.isPackaged ? path.join(process.resourcesPath, 'agent', 'AKKAIYN-agent.exe') : path.join(__dirname, 'agent-bin', 'AKKAIYN-agent.exe');
  return fs.existsSync(p) ? p : null;
}

function startAgent(cfg) {
  if (agentProc && agentCfg && agentCfg.token === cfg.token && agentCfg.server === cfg.server) return;
  stopAgent();
  agentCfg = cfg;
  const exe = agentExe();
  if (!exe) { console.log('агент не найден'); return; }
  agentProc = spawn(exe, ['--embedded'], {
    env: { ...process.env, AKKAIYN_SERVER: cfg.server, AKKAIYN_KEY: cfg.token,
      AKKAIYN_EMBED_URL: `http://127.0.0.1:${controlPort}`, AKKAIYN_EMBED_TOKEN: TOKEN },
    windowsHide: true, stdio: 'ignore',
  });
  agentProc.on('exit', () => { agentProc = null; });
}

function stopAgent() { if (agentProc) { try { agentProc.kill(); } catch (e) {} agentProc = null; } }

// ------------------------------------------------------------------ облачные обновления
// Новая версия скачивается в фоне с GitHub (desktop-latest) и ставится при перезапуске.
let updateReady = null;
function setupUpdates() {
  if (!app.isPackaged || !autoUpdater) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', info => {
    updateReady = info.version;
    if (chat) chat.webContents.send('update-ready', info.version);
  });
  autoUpdater.on('error', e => console.log('обновление:', e && e.message));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 10000);
  setInterval(check, 30 * 60 * 1000);
}
ipcMain.on('update', (e, m) => {
  if (m === 'install' && updateReady && autoUpdater) { stopAgent(); autoUpdater.quitAndInstall(true, true); }
  if (m === 'ask' && updateReady && chat) chat.webContents.send('update-ready', updateReady);
});

// ------------------------------------------------------------------ запуск
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(async () => {
  session.fromPartition('persist:browser').setUserAgent(UA);
  // микрофон и камера — только для чата AKKAIYN; сайтам во встроенном браузере — как в обычном браузере, по запросу
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(['media', 'notifications', 'clipboard-sanitized-write'].includes(perm)));
  await startControlServer();
  createWindow();
  setupUpdates();
});
app.on('window-all-closed', () => { stopAgent(); app.quit(); });
app.on('before-quit', stopAgent);
