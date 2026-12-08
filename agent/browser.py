"""Браузер AKKAIYN: встроенный браузер — Edge/Chrome без окна (headless), его видно только в панели AKKAIYN.
ИИ управляет им через протокол DevTools; пользователь кликает и печатает прямо в панели (browser_ui).

Отдельный профиль (%APPDATA%/AKKAIYN/browser): входы на сайты сохраняются между запусками,
личный браузер пользователя не трогается. Никаких тяжёлых библиотек: только HTTP и WebSocket.
"""
import base64
import io
import json
import os
import shutil
import subprocess
import time
import urllib.parse
import urllib.request
from pathlib import Path

PORT = int(os.environ.get("AKKAIYN_BROWSER_PORT", "9333"))
PROFILE = Path(os.environ.get("APPDATA") or Path.home()) / "AKKAIYN" / "browser"
STATE = {"tab": None}

READ_JS = r"""(() => {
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
    const label = (e.getAttribute('aria-label') || e.innerText || e.value || e.placeholder || e.title || e.name || e.alt || '')
      .trim().replace(/\s+/g, ' ').slice(0, 80);
    const kind = e.tagName.toLowerCase() + (e.type && e.tagName !== 'BUTTON' ? ':' + e.type : '');
    out.push('[' + n + '] ' + kind + ' "' + label + '"' + (r.top > innerHeight ? ' (ниже, прокрути)' : r.bottom < 0 ? ' (выше)' : ''));
    if (n >= 150) break;
  }
  const text = (document.body ? document.body.innerText : '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').slice(0, 6000);
  return {url: location.href, title: document.title, elements: out.join('\n'), text};
})()"""

POINT_JS = r"""((n) => {
  const e = document.querySelector('[data-akk="' + n + '"]');
  if (!e) return null;
  e.scrollIntoView({block: 'center', inline: 'center'});
  const r = e.getBoundingClientRect();
  return {x: r.left + r.width / 2, y: r.top + r.height / 2,
          editable: e.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.tagName)};
})"""


# ------------------------------------------------------------------ запуск браузера
def _http(path, method="GET"):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", method=method)
    with urllib.request.urlopen(req, timeout=5) as r:
        body = r.read()
    try:
        return json.loads(body or b"null")
    except ValueError:
        return None


def _alive():
    try:
        _http("/json/version")
        return True
    except Exception:
        return False


def _find_exe():
    local = os.environ.get("LOCALAPPDATA", "")
    cands = [r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
             r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
             r"C:\Program Files\Google\Chrome\Application\chrome.exe",
             str(Path(local) / r"Google\Chrome\Application\chrome.exe"),
             shutil.which("msedge"), shutil.which("chrome"), shutil.which("google-chrome"), shutil.which("chromium")]
    return next((c for c in cands if c and Path(c).exists()), None)


UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0")


def _visible_wanted():
    return os.environ.get("AKKAIYN_BROWSER_VISIBLE") == "1"


def _shutdown():
    """Закрыть уже запущенный браузер (например, старое видимое окно), чтобы перезапустить встроенным."""
    try:
        ver = _http("/json/version")
        c = CDP(ver["webSocketDebuggerUrl"])
        try:
            c.call("Browser.close", {}, timeout=5)
        except Exception:
            pass
        c.close()
    except Exception:
        pass
    for _ in range(20):
        time.sleep(0.25)
        if not _alive():
            return


def ensure():
    if _alive():
        try:
            headless = "Headless" in (_http("/json/version") or {}).get("Browser", "") or STATE.get("headless")
        except Exception:
            headless = True
        if headless or _visible_wanted():
            return
        _shutdown()  # было видимое окно — перезапускаем встроенным
    exe = _find_exe()
    if not exe:
        raise RuntimeError("Не найден Microsoft Edge или Google Chrome")
    PROFILE.mkdir(parents=True, exist_ok=True)
    flags = 0x08000000 if os.name == "nt" else 0
    args = [exe, f"--remote-debugging-port={PORT}", f"--user-data-dir={PROFILE}",
            "--no-first-run", "--no-default-browser-check", "--window-size=1280,800",
            "--remote-allow-origins=*", "--disable-features=Translate", "about:blank"]
    if os.environ.get("AKKAIYN_BROWSER_VISIBLE") != "1":
        args[1:1] = ["--headless=new", f"--user-agent={UA}"]  # встроенный: без окна, виден только в панели AKKAIYN
        STATE["headless"] = True
    subprocess.Popen(args, creationflags=flags)
    for _ in range(60):
        time.sleep(0.25)
        if _alive():
            return
    raise RuntimeError("Браузер не запустился")


def _pages():
    return [t for t in (_http("/json/list") or []) if t.get("type") == "page"]


def _current():
    pages = _pages()
    if not pages:
        pages = [_http("/json/new?about:blank", "PUT")]
    cur = next((p for p in pages if p["id"] == STATE["tab"]), None) or pages[0]
    STATE["tab"] = cur["id"]
    return cur


class CDP:
    def __init__(self, url):
        from websockets.sync.client import connect
        self.ws = connect(url, max_size=64_000_000, open_timeout=10)
        self.n = 0

    def call(self, method, params=None, timeout=30):
        self.n += 1
        mid = self.n
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        end = time.time() + timeout
        while time.time() < end:
            msg = json.loads(self.ws.recv(timeout=max(0.1, end - time.time())))
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(msg["error"].get("message", "ошибка браузера"))
                return msg.get("result", {})
        raise TimeoutError(method)

    def js(self, expr, timeout=20):
        r = self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True}, timeout)
        if r.get("exceptionDetails"):
            raise RuntimeError(r["exceptionDetails"].get("text", "ошибка JS"))
        return r.get("result", {}).get("value")

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass


def session():
    ensure()
    page = _current()
    return CDP(page["webSocketDebuggerUrl"])


def _wait_load(c, timeout=12):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if c.js("document.readyState") == "complete":
                break
        except Exception:
            pass
        time.sleep(0.3)
    time.sleep(0.4)


def _shot(c):
    from PIL import Image
    data = base64.b64decode(c.call("Page.captureScreenshot", {"format": "jpeg", "quality": 70})["data"])
    img = Image.open(io.BytesIO(data)).convert("RGB")
    if img.width > 1100:
        img = img.resize((1100, round(img.height * 1100 / img.width)), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=65)
    return base64.b64encode(buf.getvalue()).decode()


def _meta(c=None):
    """Строка-заголовок для панели «Браузер»: вкладки, адрес, заголовок."""
    pages = _pages()
    tabs = [{"i": i + 1, "title": (p.get("title") or p.get("url") or "")[:60], "url": p.get("url", ""),
             "active": p["id"] == STATE["tab"]} for i, p in enumerate(pages)]
    cur = next((t for t in tabs if t["active"]), tabs[0] if tabs else {"title": "", "url": ""})
    return "@@BROWSER " + json.dumps({"url": cur["url"], "title": cur["title"], "tabs": tabs}, ensure_ascii=False)


def _result(c, text):
    img = _shot(c)
    head = _meta()
    return head + "\n" + text, img


def _tabs_text():
    return "\n".join(f"{'→' if p['id'] == STATE['tab'] else ' '} {i + 1}. {p.get('title') or '(без названия)'} — {p.get('url')}"
                     for i, p in enumerate(_pages()))


# ------------------------------------------------------------------ инструменты
def t_open(a):
    url = str(a.get("url", "")).strip() or "about:blank"
    if not url.startswith(("http://", "https://", "about:", "file:")):
        url = ("https://" + url) if "." in url and " " not in url else "https://www.google.com/search?q=" + urllib.parse.quote(url)
    ensure()
    if a.get("new_tab"):
        t = _http("/json/new?" + url, "PUT")
        STATE["tab"] = t["id"]
        _http(f"/json/activate/{t['id']}")
        c = session()
    else:
        c = session()
        c.call("Page.navigate", {"url": url})
    try:
        _wait_load(c)
        return _result(c, f"Открыто: {c.js('document.title')} — {c.js('location.href')}\n"
                          "Чтобы увидеть текст и кнопки страницы — browser_read.")
    finally:
        c.close()


def t_read(a):
    c = session()
    try:
        r = c.js(READ_JS)
        return _result(c, f"Страница: {r['title']} — {r['url']}\n\nЭлементы (номер для browser_click/browser_type):\n"
                          f"{r['elements'] or 'нет'}\n\nТекст страницы:\n{r['text']}")
    finally:
        c.close()


def _point(c, ref):
    p = c.js(POINT_JS + f"({int(ref)})")
    if not p:
        raise RuntimeError(f"Элемент [{ref}] не найден — сначала вызови browser_read, номера меняются после перехода")
    time.sleep(0.25)
    return p


def _click_at(c, x, y):
    for t in ("mouseMoved", "mousePressed", "mouseReleased"):
        c.call("Input.dispatchMouseEvent", {"type": t, "x": x, "y": y, "button": "left", "clickCount": 1})


def t_click(a):
    c = session()
    try:
        p = _point(c, a.get("ref"))
        before = c.js("location.href")
        _click_at(c, p["x"], p["y"])
        time.sleep(0.8)
        if c.js("location.href") != before:
            _wait_load(c)
        return _result(c, f"Нажал [{a.get('ref')}]. Сейчас: {c.js('document.title')} — {c.js('location.href')}")
    finally:
        c.close()


def t_type(a):
    c = session()
    try:
        p = _point(c, a.get("ref"))
        _click_at(c, p["x"], p["y"])
        if a.get("clear", True):
            c.js(f"(() => {{ const e = document.querySelector('[data-akk=\"{int(a.get('ref'))}\"]'); "
                 "if (e && 'value' in e) { e.value = ''; e.dispatchEvent(new Event('input', {bubbles: true})) } })()")
        c.call("Input.insertText", {"text": str(a.get("text", ""))})
        if a.get("enter"):
            for t in ("keyDown", "keyUp"):
                c.call("Input.dispatchKeyEvent", {"type": t, "key": "Enter", "code": "Enter",
                                                  "windowsVirtualKeyCode": 13, "text": "\r" if t == "keyDown" else ""})
            time.sleep(1.0)
            _wait_load(c)
        return _result(c, f"Ввёл текст в [{a.get('ref')}]" + (" и нажал Enter" if a.get("enter") else ""))
    finally:
        c.close()


def t_scroll(a):
    c = session()
    try:
        dy = -int(a.get("amount", -5) or -5) * 120
        w, h = c.js("[innerWidth, innerHeight]")
        c.call("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": w / 2, "y": h / 2, "deltaX": 0, "deltaY": dy})
        time.sleep(0.6)
        return _result(c, "Прокрутил " + ("вниз" if dy > 0 else "вверх"))
    finally:
        c.close()


def t_back(a):
    c = session()
    try:
        c.js("history.back()")
        time.sleep(0.8)
        _wait_load(c)
        return _result(c, f"Назад: {c.js('document.title')} — {c.js('location.href')}")
    finally:
        c.close()


def t_tabs(a):
    ensure()
    _current()
    c = session()
    try:
        return _result(c, "Вкладки:\n" + _tabs_text())
    finally:
        c.close()


def t_switch(a):
    ensure()
    pages = _pages()
    i = int(a.get("index", 1) or 1) - 1
    if not 0 <= i < len(pages):
        raise RuntimeError(f"Нет вкладки №{i + 1}. Открыто: {len(pages)}")
    STATE["tab"] = pages[i]["id"]
    _http(f"/json/activate/{pages[i]['id']}")
    c = session()
    try:
        return _result(c, f"Переключился на вкладку {i + 1}: {pages[i].get('title')}")
    finally:
        c.close()


def t_close(a):
    ensure()
    pages = _pages()
    i = int(a.get("index", 0) or 0) - 1
    target = pages[i] if 0 <= i < len(pages) else next((p for p in pages if p["id"] == STATE["tab"]), None)
    if target:
        _http(f"/json/close/{target['id']}")
        if target["id"] == STATE["tab"]:
            STATE["tab"] = None
    time.sleep(0.3)
    return t_tabs({})


def t_shot(a):
    c = session()
    try:
        return _result(c, f"Снимок вкладки: {c.js('document.title')} — {c.js('location.href')}")
    finally:
        c.close()


KEYS = {"Enter": 13, "Backspace": 8, "Tab": 9, "Escape": 27, "Delete": 46, "ArrowLeft": 37, "ArrowUp": 38,
        "ArrowRight": 39, "ArrowDown": 40, "Home": 36, "End": 35, "PageUp": 33, "PageDown": 34}


def t_ui(a):
    """Действия самого пользователя в панели: клик, ввод, клавиша, прокрутка, адрес, назад/вперёд/обновить."""
    act = a.get("action")
    if act == "tabs_new":
        return t_open({"url": a.get("url") or "https://www.google.com", "new_tab": True})
    if act == "tab":
        return t_switch({"index": a.get("index")})
    if act == "close":
        return t_close({"index": a.get("index")})
    if act == "navigate":
        return t_open({"url": a.get("url", "")})
    c = session()
    try:
        if act == "click":
            w, h = c.js("[innerWidth, innerHeight]")
            x, y = float(a.get("x", 0)) * w, float(a.get("y", 0)) * h
            _click_at(c, x, y)
            time.sleep(0.6)
        elif act == "type":
            c.call("Input.insertText", {"text": str(a.get("text", ""))[:2000]})
        elif act == "key":
            k = str(a.get("key", ""))
            code = KEYS.get(k)
            if code:
                for t in ("keyDown", "keyUp"):
                    c.call("Input.dispatchKeyEvent", {"type": t, "key": k, "code": k, "windowsVirtualKeyCode": code,
                                                      "text": "\r" if (k == "Enter" and t == "keyDown") else ""})
                if k == "Enter":
                    time.sleep(0.8)
        elif act == "scroll":
            w, h = c.js("[innerWidth, innerHeight]")
            c.call("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": w / 2, "y": h / 2, "deltaX": 0,
                                                "deltaY": int(a.get("dy", 400))})
            time.sleep(0.3)
        elif act == "back":
            c.js("history.back()")
            time.sleep(0.8)
        elif act == "forward":
            c.js("history.forward()")
            time.sleep(0.8)
        elif act == "reload":
            c.call("Page.reload", {})
            _wait_load(c)
        return _result(c, "ok")
    finally:
        c.close()


def _embedded(name):
    """В приложении AKKAIYN AI браузер настоящий (Electron): команды уходят туда."""
    def run(a):
        body = json.dumps({"tool": name, "args": a or {}}).encode()
        req = urllib.request.Request(os.environ["AKKAIYN_EMBED_URL"] + "/tool", data=body, method="POST",
                                     headers={"Content-Type": "application/json",
                                              "X-Akkaiyn-Token": os.environ.get("AKKAIYN_EMBED_TOKEN", "")})
        with urllib.request.urlopen(req, timeout=90) as r:
            out = json.loads(r.read())
        if not out.get("ok"):
            raise RuntimeError(out.get("result", "ошибка браузера"))
        return (out["result"], out["image"]) if out.get("image") else out["result"]
    return run


TOOLS = {"browser_ui": t_ui, "browser_open": t_open, "browser_read": t_read, "browser_click": t_click, "browser_type": t_type,
         "browser_scroll": t_scroll, "browser_back": t_back, "browser_tabs": t_tabs, "browser_switch": t_switch,
         "browser_close": t_close, "browser_screenshot": t_shot}

if os.environ.get("AKKAIYN_EMBED_URL"):
    TOOLS = {k: _embedded(k) for k in TOOLS}
