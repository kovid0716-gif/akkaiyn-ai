"""Облачный встроенный браузер AKKAIYN на базе Playwright (Chromium).

Используется, когда у пользователя не подключён ПК-агент (например, вход с телефона или сайта).
У каждого активного пользователя — своя изолированная вкладка/контекст с автозакрытием по простою.
"""
import asyncio
import base64
import json
import os
import time
from urllib.parse import quote_plus

MAX_BROWSERS = int(os.environ.get("MAX_CLOUD_BROWSERS", "5"))
IDLE_TTL = int(os.environ.get("CLOUD_BROWSER_TTL", "600"))  # секунд простоя до закрытия
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

READ_JS = """(() => {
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
})()"""

_PW = None
_BROWSER = None
_INIT_LOCK = asyncio.Lock()
_SESSIONS = {}  # uid -> CloudSession


def _normalize(u: str) -> str:
    u = str(u or "").strip()
    if not u:
        return "https://www.google.com"
    if u.startswith(("http://", "https://", "about:")):
        return u
    if "." in u and " " not in u:
        return "https://" + u
    return "https://www.google.com/search?q=" + quote_plus(u)


async def _ensure_browser():
    global _PW, _BROWSER
    if _BROWSER and _BROWSER.is_connected():
        return _BROWSER
    async with _INIT_LOCK:
        if _BROWSER and _BROWSER.is_connected():
            return _BROWSER
        try:
            from playwright.async_api import async_playwright
        except ImportError as e:
            raise RuntimeError("Playwright не установлен на сервере (pip install playwright && playwright install chromium).") from e
        _PW = await async_playwright().start()
        _BROWSER = await _PW.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-setuid-sandbox"],
        )
        return _BROWSER


class CloudSession:
    def __init__(self, uid, ctx):
        self.uid = uid
        self.ctx = ctx
        self.pages = []
        self.idx = 0
        self.last_used = time.time()
        self.lock = asyncio.Lock()

    def touch(self):
        self.last_used = time.time()

    def active(self):
        self.pages = [p for p in self.pages if not p.is_closed()]
        if not self.pages:
            return None
        self.idx = max(0, min(self.idx, len(self.pages) - 1))
        return self.pages[self.idx]

    async def ensure_page(self):
        p = self.active()
        if p is None:
            p = await self.ctx.new_page()
            self.pages.append(p)
            self.idx = len(self.pages) - 1
            await p.goto("https://www.google.com", wait_until="domcontentloaded", timeout=15000)
        return p

    async def close(self):
        try:
            await self.ctx.close()
        except Exception:
            pass


async def _cleanup_idle():
    now = time.time()
    stale = [uid for uid, s in _SESSIONS.items() if now - s.last_used > IDLE_TTL]
    for uid in stale:
        s = _SESSIONS.pop(uid, None)
        if s:
            await s.close()
    while len(_SESSIONS) >= MAX_BROWSERS:
        oldest_uid = min(_SESSIONS, key=lambda k: _SESSIONS[k].last_used)
        s = _SESSIONS.pop(oldest_uid, None)
        if s:
            await s.close()


async def _get_session(uid) -> CloudSession:
    s = _SESSIONS.get(uid)
    if s:
        s.touch()
        return s
    await _cleanup_idle()
    br = await _ensure_browser()
    ctx = await br.new_context(viewport={"width": 1200, "height": 800}, user_agent=UA, locale="ru-RU")
    s = CloudSession(uid, ctx)
    _SESSIONS[uid] = s
    return s


async def close_session(uid):
    s = _SESSIONS.pop(uid, None)
    if s:
        await s.close()


async def _tab_info(s: CloudSession):
    s.pages = [p for p in s.pages if not p.is_closed()]
    tabs = []
    for i, p in enumerate(s.pages):
        try:
            title = await p.title()
        except Exception:
            title = ""
        tabs.append({"i": i + 1, "title": title or p.url, "url": p.url, "active": i == s.idx})
    return tabs


async def _pack_result(s: CloudSession, text: str):
    p = s.active()
    tabs = await _tab_info(s)
    cur = next((t for t in tabs if t["active"]), {"title": "", "url": ""})
    head = "@@BROWSER " + json.dumps({"url": cur["url"], "title": cur["title"], "tabs": tabs}, ensure_ascii=False)
    img = None
    if p:
        try:
            raw = await p.screenshot(type="jpeg", quality=60)
            img = base64.b64encode(raw).decode()
        except Exception:
            img = None
    return {"ok": True, "result": head + "\n" + text, "image": img}


async def call(uid, tool: str, args: dict):
    try:
        s = await _get_session(uid)
    except Exception as e:
        return {"ok": False, "result": str(e)}
    async with s.lock:
        s.touch()
        a = args or {}
        try:
            if tool == "browser_open":
                url = _normalize(a.get("url", ""))
                if a.get("new_tab") or s.active() is None:
                    p = await s.ctx.new_page()
                    s.pages.append(p)
                    s.idx = len(s.pages) - 1
                else:
                    p = s.active()
                await p.goto(url, wait_until="domcontentloaded", timeout=20000)
                await p.wait_for_timeout(400)
                return await _pack_result(s, f"Открыто: {await p.title()} — {p.url}\nЧтобы увидеть элементы — вызови browser_read.")

            if tool == "browser_tabs":
                tabs = await _tab_info(s)
                lines = [f"{'→' if t['active'] else ' '} {t['i']}. {t['title']} — {t['url']}" for t in tabs]
                return await _pack_result(s, "Вкладки:\n" + ("\n".join(lines) or "нет"))

            if tool == "browser_switch":
                idx = int(a.get("index", 1)) - 1
                s.pages = [p for p in s.pages if not p.is_closed()]
                if not (0 <= idx < len(s.pages)):
                    return {"ok": False, "result": f"Нет вкладки №{idx + 1}. Открыто: {len(s.pages)}"}
                s.idx = idx
                return await _pack_result(s, f"Переключился на вкладку {idx + 1}")

            if tool == "browser_close":
                s.pages = [p for p in s.pages if not p.is_closed()]
                idx = int(a["index"]) - 1 if a.get("index") else s.idx
                if 0 <= idx < len(s.pages):
                    p = s.pages.pop(idx)
                    await p.close()
                    s.idx = max(0, min(s.idx, len(s.pages) - 1))
                return await _pack_result(s, "Вкладка закрыта")

            p = await s.ensure_page()

            if tool == "browser_read":
                r = await p.evaluate(READ_JS)
                return await _pack_result(
                    s, f"Страница: {r['title']} — {r['url']}\n\nЭлементы (номер для browser_click/browser_type):\n{r['elements'] or 'нет'}\n\nТекст страницы:\n{r['text']}"
                )

            if tool == "browser_click":
                ref = int(a["ref"])
                loc = p.locator(f'[data-akk="{ref}"]').first
                if await loc.count() == 0:
                    return {"ok": False, "result": f"Элемент [{ref}] не найден — сначала вызови browser_read."}
                await loc.scroll_into_view_if_needed(timeout=5000)
                await loc.click(timeout=8000)
                await p.wait_for_timeout(700)
                return await _pack_result(s, f"Нажал [{ref}]. Сейчас: {await p.title()} — {p.url}")

            if tool == "browser_type":
                ref = int(a["ref"])
                loc = p.locator(f'[data-akk="{ref}"]').first
                if await loc.count() == 0:
                    return {"ok": False, "result": f"Элемент [{ref}] не найден — сначала вызови browser_read."}
                await loc.scroll_into_view_if_needed(timeout=5000)
                await loc.click(timeout=5000)
                if a.get("clear", True):
                    await loc.fill("")
                await loc.type(str(a.get("text", "")), delay=15)
                if a.get("enter"):
                    await p.keyboard.press("Enter")
                    await p.wait_for_timeout(800)
                return await _pack_result(s, f"Ввёл текст в [{ref}]" + (" и нажал Enter" if a.get("enter") else ""))

            if tool == "browser_scroll":
                amt = int(a.get("amount", -5))
                await p.mouse.wheel(0, -amt * 120)
                await p.wait_for_timeout(300)
                return await _pack_result(s, "Прокрутил")

            if tool == "browser_back":
                await p.go_back(wait_until="domcontentloaded", timeout=15000)
                await p.wait_for_timeout(400)
                return await _pack_result(s, f"Назад: {await p.title()} — {p.url}")

            if tool == "browser_ui":
                act = a.get("action", "refresh")
                if act == "navigate":
                    await p.goto(_normalize(a.get("url", "")), wait_until="domcontentloaded", timeout=20000)
                    await p.wait_for_timeout(300)
                elif act == "back":
                    await p.go_back(wait_until="domcontentloaded", timeout=15000)
                elif act == "forward":
                    await p.go_forward(wait_until="domcontentloaded", timeout=15000)
                elif act == "reload":
                    await p.reload(wait_until="domcontentloaded", timeout=20000)
                elif act == "tabs_new":
                    np = await s.ctx.new_page()
                    s.pages.append(np)
                    s.idx = len(s.pages) - 1
                    await np.goto("https://www.google.com", wait_until="domcontentloaded", timeout=15000)
                elif act == "tab":
                    idx = int(a.get("index", 1)) - 1
                    if 0 <= idx < len(s.pages):
                        s.idx = idx
                elif act == "click":
                    vp = p.viewport_size or {"width": 1200, "height": 800}
                    x = max(0, min(vp["width"] - 1, round(float(a.get("x", 0.5)) * vp["width"])))
                    y = max(0, min(vp["height"] - 1, round(float(a.get("y", 0.5)) * vp["height"])))
                    await p.mouse.click(x, y)
                    await p.wait_for_timeout(500)
                elif act == "type":
                    await p.keyboard.type(str(a.get("text", "")), delay=10)
                elif act == "key":
                    await p.keyboard.press(str(a.get("key", "Enter")))
                    await p.wait_for_timeout(400)
                elif act == "scroll":
                    await p.mouse.wheel(0, int(a.get("dy", 300)))
                    await p.wait_for_timeout(200)
                return await _pack_result(s, "ok")

            return {"ok": False, "result": f"Неизвестный инструмент браузера: {tool}"}
        except Exception as e:
            return {"ok": False, "result": f"{type(e).__name__}: {e}"}
