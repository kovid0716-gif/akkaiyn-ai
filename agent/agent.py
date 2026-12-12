"""AKKAIYN Agent — «руки» AKKAIYN AI на компьютере.

Подключается к серверу AKKAIYN на Render и выполняет его команды:
скриншоты, клики, ввод текста, программы, файлы, команды PowerShell.
Каждое действие сначала подтверждается в веб-панели (если не включено «Разрешать всё»).

Запуск: start_agent.bat (Windows) или  python agent.py
"""
import asyncio
import base64
import ctypes
import getpass
import hashlib
import io
import json
import shutil
import re
import os
import platform
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import websockets

VERSION = "1.0.0"
HERE = Path(__file__).resolve().parent
CONFIG_FILE = HERE / "agent_config.json"
STATE = {"status": "starting", "text": "Запуск…"}  # читает приложение в трее


def set_state(status, text):
    STATE.update(status=status, text=text)
    print(text)
IS_WIN = platform.system() == "Windows"
POOL = ThreadPoolExecutor(max_workers=1)  # все действия по очереди в одном потоке (нужно для COM/UIA)

if IS_WIN:
    try:  # реальные пиксели, чтобы координаты скриншота совпадали с кликами
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


# ------------------------------------------------------------------ настройки
def load_config():
    cfg = {}
    if CONFIG_FILE.exists():
        try:
            cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8-sig"))
        except ValueError:
            print("agent_config.json повреждён, введём данные заново.")
    changed = False
    if not cfg.get("server"):
        cfg["server"] = input("Адрес сервера AKKAIYN (например https://akkaiyn-ai.onrender.com): ").strip()
        changed = True
    if not cfg.get("token"):
        cfg["token"] = getpass.getpass("Ключ агента из личного кабинета (ввод скрыт): ").strip()
        changed = True
    cfg.setdefault("allow_commands", True)
    if changed:
        CONFIG_FILE.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"Сохранено в {CONFIG_FILE.name}")
    return cfg


def ws_url(server):
    s = server.strip().rstrip("/")
    if s.startswith("https://"):
        s = "wss://" + s[8:]
    elif s.startswith("http://"):
        s = "ws://" + s[7:]
    elif not s.startswith(("ws://", "wss://")):
        s = "wss://" + s
    return s + "/ws/agent"


def http_url(server):
    s = server.strip().rstrip("/")
    return s if s.startswith("http") else "https://" + s


# ------------------------------------------------------------------ пути
def desktop_dir():
    home = Path.home()
    for p in (home / "Desktop", home / "OneDrive" / "Desktop", home / "OneDrive" / "Рабочий стол", home / "Рабочий стол"):
        if p.is_dir():
            return p
    return home


def resolve(path):
    p = str(path or "").strip().strip('"')
    low = p.lower()
    if low in ("", "~", "home", "домашняя"):
        return Path.home()
    for alias in ("desktop", "рабочий стол"):
        if low == alias or low.startswith(alias + "/") or low.startswith(alias + "\\"):
            return desktop_dir() / p[len(alias):].lstrip("/\\")
    return Path(os.path.expandvars(os.path.expanduser(p)))


# ------------------------------------------------------------------ экран
SHOT = {"scale": 1.0, "left": 0, "top": 0, "width": 1920, "height": 1080}
ELEMENTS = []
_CLIP_GEN = 0
STREAM_ON = threading.Event()
STREAM_FPS = 6
_LAST_HASH = ""
_LAST_KEYFRAME = 0.0


def grabber():
    import mss
    return mss.MSS() if hasattr(mss, "MSS") else mss.mss()


def gui():
    import pyautogui
    pyautogui.FAILSAFE = True  # увести мышь в угол экрана = аварийная остановка
    pyautogui.PAUSE = 0.15
    return pyautogui


def screen_size():
    try:
        with grabber() as s:
            m = s.monitors[1]
            return f"{m['width']}x{m['height']}"
    except Exception:
        return "неизвестно"


def capture_frame(max_w=1280, quality=60, dedup=False):
    global _LAST_HASH, _LAST_KEYFRAME
    from PIL import Image, ImageDraw
    with grabber() as s:
        m = s.monitors[1]
        raw = s.grab(m)
    img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
    scale = 1.0
    if img.width > max_w:
        scale = img.width / max_w
        img = img.resize((max_w, round(img.height / scale)), Image.BILINEAR if dedup else Image.LANCZOS)
    SHOT.update(scale=scale, left=m["left"], top=m["top"], width=m["width"], height=m["height"])
    try:
        cx, cy = gui().position()
        cx, cy = (cx - m["left"]) / scale, (cy - m["top"]) / scale
        if 0 <= cx < img.width and 0 <= cy < img.height:
            d = ImageDraw.Draw(img)
            d.ellipse((cx - 7, cy - 7, cx + 7, cy + 7), outline=(255, 40, 40), width=2)
            d.line((cx - 11, cy, cx + 11, cy), fill=(255, 40, 40))
            d.line((cx, cy - 11, cx, cy + 11), fill=(255, 40, 40))
    except Exception:
        pass
    if dedup:
        h = hashlib.md5(img.tobytes()[::64]).hexdigest()
        now = time.time()
        if h == _LAST_HASH and now - _LAST_KEYFRAME < 2.5:
            return None
        _LAST_HASH = h
        _LAST_KEYFRAME = now
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=quality)
    return base64.b64encode(buf.getvalue()).decode(), img.width, img.height, m["width"], m["height"]


def t_screenshot(a):
    b64, iw, ih, mw, mh = capture_frame(max_w=1280, quality=60, dedup=False)
    return (f"Скриншот {iw}x{ih} (экран {mw}x{mh}). "
            f"Координаты для click указывай в пикселях этого скриншота."), b64


def to_screen(x, y):
    return round(SHOT["left"] + int(x) * SHOT["scale"]), round(SHOT["top"] + int(y) * SHOT["scale"])


def t_click(a):
    pg = gui()
    x, y = to_screen(a["x"], a["y"])
    pg.click(x, y, clicks=2 if a.get("double") else 1, button=a.get("button") or "left")
    return f"Клик в ({x}, {y}) на экране."


def t_type(a):
    global _CLIP_GEN
    import pyperclip
    pg = gui()
    text = str(a.get("text", ""))
    _CLIP_GEN += 1
    my_gen = _CLIP_GEN
    try:
        old = pyperclip.paste()
    except Exception:
        old = None
    pyperclip.copy(text)
    pg.hotkey("ctrl", "v")
    time.sleep(0.2)
    if a.get("enter"):
        pg.press("enter")
    if old is not None:
        def _restore():
            if _CLIP_GEN == my_gen:
                try:
                    pyperclip.copy(old)
                except Exception:
                    pass
        threading.Timer(1.0, _restore).start()
    return f"Напечатано {len(text)} символов" + (" и нажат Enter." if a.get("enter") else ".")


KEYMAP = {"win": "win", "windows": "win", "enter": "enter", "ввод": "enter", "esc": "esc", "escape": "esc",
          "del": "delete", "ctrl": "ctrl", "control": "ctrl", "alt": "alt", "shift": "shift", "tab": "tab",
          "space": "space", "пробел": "space", "backspace": "backspace", "pgup": "pageup", "pgdn": "pagedown"}


def t_hotkey(a):
    pg = gui()
    keys = [KEYMAP.get(k.strip().lower(), k.strip().lower()) for k in str(a.get("keys", "")).replace(" ", "+").split("+") if k.strip()]
    if not keys:
        return "Не указаны клавиши."
    bad = [k for k in keys if k not in pg.KEYBOARD_KEYS]
    if bad:
        raise ValueError(f"Неизвестные клавиши: {bad}")
    pg.hotkey(*keys) if len(keys) > 1 else pg.press(keys[0])
    return "Нажато: " + "+".join(keys)


def t_scroll(a):
    pg = gui()
    if a.get("x") is not None and a.get("y") is not None:
        pg.moveTo(*to_screen(a["x"], a["y"]))
    pg.scroll(int(a.get("amount", -5)) * 120 if IS_WIN else int(a.get("amount", -5)))
    return "Прокручено."


def t_move(a):
    x, y = to_screen(a["x"], a["y"])
    gui().moveTo(x, y, duration=0.15)
    return f"Курсор в ({x}, {y})."


def t_drag(a):
    pg = gui()
    x1, y1 = to_screen(a["x1"], a["y1"])
    x2, y2 = to_screen(a["x2"], a["y2"])
    pg.moveTo(x1, y1)
    pg.dragTo(x2, y2, duration=0.5, button="left")
    return f"Перетащено из ({x1}, {y1}) в ({x2}, {y2})."


def t_windows(a):
    if not IS_WIN:
        return "Список окон доступен только в Windows."
    import pygetwindow as gw
    wins = [w for w in gw.getAllWindows() if w.title.strip() and w.visible and w.width > 50]
    active = gw.getActiveWindow()
    lines = [("▶ " if active and w._hWnd == active._hWnd else "  ") + w.title for w in wins[:40]]
    return "Открытые окна (▶ — активное):\n" + "\n".join(lines)


def t_focus(a):
    if not IS_WIN:
        return "Только в Windows."
    import pygetwindow as gw
    title = str(a.get("title", "")).lower()
    for w in gw.getAllWindows():
        if title and title in w.title.lower() and w.visible:
            try:
                if w.isMinimized:
                    w.restore()
                gui().press("alt")  # обход запрета Windows на перехват фокуса
                w.activate()
            except Exception:
                pass
            return f"Активно окно: {w.title}"
    raise ValueError(f"Окно с «{a.get('title')}» в заголовке не найдено.")


UI_TYPES = {"Button", "Edit", "MenuItem", "TabItem", "Hyperlink", "ListItem", "CheckBox", "RadioButton",
            "ComboBox", "TreeItem", "SplitButton", "Document", "MenuBarItem", "DataItem"}


def t_ui_elements(a):
    if not IS_WIN:
        return "Список элементов доступен только в Windows."
    from pywinauto import Desktop
    hwnd = ctypes.windll.user32.GetForegroundWindow()
    win = Desktop(backend="uia").window(handle=hwnd)
    flt = str(a.get("filter") or "").lower()
    ELEMENTS.clear()
    lines = []
    start = time.time()
    for el in win.descendants():
        if time.time() - start > 8 or len(ELEMENTS) >= 120:
            break
        try:
            info = el.element_info
            ctype = info.control_type
            if ctype not in UI_TYPES or not el.is_visible():
                continue
            name = (info.name or "").strip().replace("\n", " ")[:60]
            if flt and flt not in name.lower():
                continue
            r = info.rectangle
            if r.width() <= 2 or r.height() <= 2:
                continue
            ELEMENTS.append(((r.left + r.right) // 2, (r.top + r.bottom) // 2))
            lines.append(f"{len(ELEMENTS)}. [{ctype}] {name or '(без названия)'}")
        except Exception:
            continue
    title = win.window_text()
    if not lines:
        return f"Окно «{title}»: элементы не найдены (окно не поддерживает UI Automation). Используй скриншот."
    return f"Окно «{title}». Элементы:\n" + "\n".join(lines)


def t_click_element(a):
    n = int(a.get("number", 0))
    if not 1 <= n <= len(ELEMENTS):
        raise ValueError("Нет элемента с таким номером. Сначала вызови ui_elements.")
    x, y = ELEMENTS[n - 1]
    gui().click(x, y, clicks=2 if a.get("double") else 1)
    return f"Нажат элемент №{n}."


# ------------------------------------------------------------------ система и файлы
def t_info(a):
    return json.dumps({"os": f"{platform.system()} {platform.release()}", "host": socket.gethostname(),
                       "user": getpass.getuser(), "screen": screen_size(), "home": str(Path.home()),
                       "desktop": str(desktop_dir())}, ensure_ascii=False)


def find_shortcut(name):
    """Ищет программу по названию в меню Пуск и на рабочем столе (быстро, без обхода всего диска)."""
    words = [w for w in re.split(r"[\s_\-.]+", name.lower()) if w]
    if not words:
        return None
    roots = [Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "Microsoft/Windows/Start Menu/Programs",
             Path(os.environ.get("APPDATA", "")) / "Microsoft/Windows/Start Menu/Programs",
             desktop_dir(), Path(os.environ.get("PUBLIC", r"C:\Users\Public")) / "Desktop"]
    best = None
    for root in roots:
        if not root.is_dir():
            continue
        for p in root.rglob("*"):
            if p.suffix.lower() not in (".lnk", ".url", ".exe", ".appref-ms"):
                continue
            stem = p.stem.lower()
            if all(w in stem for w in words) and "uninstall" not in stem and "удал" not in stem:
                score = (stem != " ".join(words), len(stem))
                if best is None or score < best[0]:
                    best = (score, p)
    return best[1] if best else None


def t_open(a):
    target = str(a.get("target", "")).strip()
    if not target:
        raise ValueError("Не указано, что открыть.")
    path = resolve(target)
    real = str(path) if path.exists() else target
    if IS_WIN and not path.exists() and ":" not in target and not shutil.which(target):
        sc = find_shortcut(target)
        if sc:
            os.startfile(str(sc))
            time.sleep(2)
            return f"Запущено: {sc.stem}"
        raise FileNotFoundError(f"Не нашёл «{target}» в меню Пуск и на рабочем столе. "
                                "Уточни название программы или путь к файлу.")
    if IS_WIN:
        try:
            os.startfile(real)
        except OSError:
            subprocess.Popen(["cmd", "/c", "start", "", real], shell=False)
    elif platform.system() == "Darwin":
        subprocess.Popen(["open", real])
    else:
        subprocess.Popen(["xdg-open", real])
    time.sleep(1.5)
    return f"Открыто: {real}"


def t_run(a, cfg):
    if not cfg.get("allow_commands", True):
        raise PermissionError("Команды отключены в agent_config.json (allow_commands=false).")
    cmd = str(a.get("command", ""))
    if IS_WIN:
        args = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
                "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + cmd]
    else:
        args = ["bash", "-lc", cmd]
    try:
        p = subprocess.run(args, capture_output=True, timeout=90, cwd=str(Path.home()),
                           creationflags=0x08000000 if IS_WIN else 0)
    except subprocess.TimeoutExpired:
        return "Команда не закончилась за 90 секунд и была остановлена."
    out = (p.stdout or b"").decode("utf-8", "replace") + (p.stderr or b"").decode("utf-8", "replace")
    out = out.strip() or "(нет вывода)"
    if len(out) > 8000:
        out = out[:4000] + "\n…\n" + out[-3500:]
    return f"Код выхода {p.returncode}\n{out}"


def t_list_dir(a):
    p = resolve(a.get("path"))
    if not p.is_dir():
        raise FileNotFoundError(f"Папка не найдена: {p}")
    items = []
    for e in sorted(p.iterdir(), key=lambda e: (not e.is_dir(), e.name.lower()))[:200]:
        try:
            if e.is_dir():
                items.append(f"[папка] {e.name}")
            else:
                items.append(f"{e.name} ({e.stat().st_size // 1024} КБ)")
        except OSError:
            continue
    return f"{p}:\n" + ("\n".join(items) or "(пусто)")


def t_read(a):
    p = resolve(a.get("path"))
    if not p.is_file():
        raise FileNotFoundError(f"Файл не найден: {p}")
    suf = p.suffix.lower()
    if suf == ".docx":
        import docx
        text = "\n".join(par.text for par in docx.Document(str(p)).paragraphs)
    elif suf == ".pdf":
        from pypdf import PdfReader
        text = "\n\n".join(f"[стр. {i}] " + (pg.extract_text() or "") for i, pg in enumerate(PdfReader(str(p)).pages, 1))
    else:
        if p.stat().st_size > 5_000_000:
            raise ValueError("Файл слишком большой для чтения целиком.")
        raw = p.read_bytes()
        for enc in ("utf-8-sig", "cp1251"):
            try:
                text = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        else:
            text = raw.decode("utf-8", "replace")
    if len(text) > 20000:
        text = text[:20000] + f"\n…(обрезано, всего {len(text)} символов)"
    return f"{p}:\n{text}"


def t_write(a, cfg):
    if not cfg.get("allow_commands", True):
        raise PermissionError("Запись файлов отключена в agent_config.json (allow_commands=false).")
    p = resolve(a.get("path"))
    content = str(a.get("content", ""))
    p.parent.mkdir(parents=True, exist_ok=True)
    if p.suffix.lower() == ".docx":
        import docx
        d = docx.Document()
        for line in content.split("\n"):
            if line.startswith("# "):
                d.add_heading(line[2:], 1)
            elif line.startswith("## "):
                d.add_heading(line[3:], 2)
            else:
                d.add_paragraph(line)
        d.save(str(p))
    else:
        p.write_text(content, encoding="utf-8")
    return f"Сохранено: {p}"


def _norm_xy(a):
    x = max(0.0, min(1.0, float(a.get("x", 0.5))))
    y = max(0.0, min(1.0, float(a.get("y", 0.5))))
    return round(SHOT["left"] + x * SHOT["width"]), round(SHOT["top"] + y * SHOT["height"])


def t_pc_ui(a):
    act = str(a.get("action", "refresh"))
    pg = gui()
    if act == "click":
        x, y = _norm_xy(a)
        pg.click(x, y, clicks=1, button="left")
    elif act == "dblclick":
        x, y = _norm_xy(a)
        pg.click(x, y, clicks=2, button="left")
    elif act == "rightclick":
        x, y = _norm_xy(a)
        pg.click(x, y, clicks=1, button="right")
    elif act == "move":
        x, y = _norm_xy(a)
        pg.moveTo(x, y, duration=0.05)
    elif act == "scroll":
        if "x" in a and "y" in a:
            pg.moveTo(*_norm_xy(a))
        dy = int(a.get("dy", -3))
        pg.scroll(dy * 120 if IS_WIN else dy)
    elif act == "type":
        t_type({"text": a.get("text", ""), "enter": bool(a.get("enter"))})
    elif act in ("key", "hotkey"):
        t_hotkey({"keys": a.get("keys") or a.get("key") or "enter"})
    elif act != "refresh":
        raise ValueError(f"Неизвестное действие pc_ui: {act}")
    if act != "refresh":
        time.sleep(0.12)
    res = capture_frame(max_w=1280, quality=52, dedup=False)
    b64 = res[0] if res else None
    return "ok", b64


def dispatch(tool, args, cfg):
    table = {
        "system_info": t_info, "screenshot": t_screenshot, "list_windows": t_windows, "focus_window": t_focus,
        "ui_elements": t_ui_elements, "click_element": t_click_element, "click": t_click, "type_text": t_type,
        "hotkey": t_hotkey, "scroll": t_scroll, "move_mouse": t_move, "drag": t_drag, "open": t_open, "list_dir": t_list_dir, "read_file": t_read,
        "run_command": lambda a: t_run(a, cfg), "write_file": lambda a: t_write(a, cfg),
        "pc_ui": t_pc_ui,
    }
    if tool.startswith("browser_"):
        import browser  # браузер AKKAIYN (DevTools): открыть, прочитать, нажать, ввести
        table.update(browser.TOOLS)
    if tool not in table:
        return {"ok": False, "result": f"Агент не знает инструмент {tool}"}
    try:
        res = table[tool](args or {})
    except (Exception, SystemExit) as e:
        name = type(e).__name__
        if name == "FailSafeException":
            return {"ok": False, "result": "Пользователь остановил управление (мышь в углу экрана)."}
        return {"ok": False, "result": f"{name}: {e}"}
    if isinstance(res, tuple):
        return {"ok": True, "result": res[0], "image": res[1]}
    return {"ok": True, "result": res}


# ------------------------------------------------------------------ связь
def keep_awake(server, stop):
    """Бесплатный Render засыпает без запросов. Пока агент работает, будим сервер раз в 10 минут."""
    url = http_url(server) + "/health"
    while not stop.wait(600):
        try:
            urllib.request.urlopen(url, timeout=30).read()
        except Exception:
            pass


async def session(cfg):
    url = ws_url(cfg["server"])
    print(f"Подключаюсь к {url} …")
    async with websockets.connect(url, max_size=20 * 1024 * 1024, open_timeout=90, ping_interval=20, ping_timeout=40) as ws:
        await ws.send(json.dumps({"type": "auth", "token": cfg["token"], "host": socket.gethostname(),
                                  "os": f"{platform.system()} {platform.release()}", "user": getpass.getuser(),
                                  "screen": screen_size(), "version": VERSION}))
        first = json.loads(await ws.recv())
        if first.get("type") != "auth_ok":
            raise PermissionError(first.get("text", "Сервер отклонил ключ"))
        set_state("online", "✓ Подключено. AKKAIYN может управлять этим компьютером.")
        print("  Аварийная остановка: резко уведи мышь в левый верхний угол экрана или закрой это окно.")
        loop = asyncio.get_running_loop()
        stream_stop = asyncio.Event()

        def _grab_live():
            return capture_frame(max_w=1152, quality=50, dedup=True)

        async def stream_loop():
            while not stream_stop.is_set():
                if not STREAM_ON.is_set():
                    await asyncio.sleep(0.15)
                    continue
                t0 = time.monotonic()
                try:
                    frame = await loop.run_in_executor(POOL, _grab_live)
                    if frame:
                        b64, iw, ih, mw, mh = frame
                        await ws.send(json.dumps({
                            "type": "screen_frame",
                            "data": b64, "w": iw, "h": ih, "screen": f"{mw}x{mh}"
                        }))
                except Exception:
                    pass
                dt = time.monotonic() - t0
                await asyncio.sleep(max(0.05, (1.0 / max(1, min(STREAM_FPS, 10))) - dt))

        stask = asyncio.create_task(stream_loop())
        try:
            async for raw in ws:
                msg = json.loads(raw)
                mtype = msg.get("type")
                if mtype == "stream":
                    global STREAM_FPS
                    if msg.get("fps"):
                        STREAM_FPS = max(1, min(int(msg["fps"]), 10))
                    if msg.get("on"):
                        STREAM_ON.set()
                    else:
                        STREAM_ON.clear()
                    continue
                if mtype != "call":
                    continue
                tool, args = msg.get("tool"), msg.get("args") or {}
                if tool != "pc_ui":
                    print(f"→ {tool} {json.dumps(args, ensure_ascii=False)[:120]}")
                res = await loop.run_in_executor(POOL, dispatch, tool, args, cfg)
                if tool != "pc_ui":
                    print(("  ✓ " if res["ok"] else "  ✕ ") + str(res["result"])[:160].replace("\n", " "))
                await ws.send(json.dumps({"type": "result", "id": msg.get("id"), **res}))
        finally:
            STREAM_ON.clear()
            stream_stop.set()
            stask.cancel()


async def main(cfg=None):
    print(f"AKKAIYN Agent {VERSION}")
    cfg = cfg or load_config()
    stop = threading.Event()
    threading.Thread(target=keep_awake, args=(cfg["server"], stop), daemon=True).start()
    delay = 3
    while True:
        try:
            await session(cfg)
            delay = 3
            set_state("offline", "Связь закрыта сервером.")
        except PermissionError as e:
            set_state("auth_failed", f"✕ {e}")
            return
        except (OSError, asyncio.TimeoutError, websockets.WebSocketException) as e:
            set_state("offline", f"Нет связи ({type(e).__name__}). Сервер мог уснуть — он просыпается до минуты.")
        print(f"Переподключение через {delay} с…")
        await asyncio.sleep(delay)
        delay = min(delay * 2, 60)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nАгент остановлен.")
        sys.exit(0)
