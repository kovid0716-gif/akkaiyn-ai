"""AKKAIYN AI — приложение для Windows.

Значок в трее + агент управления ПК + окно панели.
При первом запуске спрашивает адрес сервера и ключ доступа (окно, без консоли).
Собирается в AKKAIYN.exe через GitHub Actions (.github/workflows/build-pc.yml).
"""
import asyncio
import ctypes
import json
import os
import shutil
import subprocess
import sys
import threading
import webbrowser
from pathlib import Path

APP_NAME = "AKKAIYN"
DEFAULT_SERVER = "https://akkaiyn-ai.onrender.com"
IS_WIN = sys.platform == "win32"
DATA_DIR = Path(os.environ.get("APPDATA") or Path.home()) / APP_NAME
DATA_DIR.mkdir(parents=True, exist_ok=True)
CONFIG = DATA_DIR / "config.json"
LOG = DATA_DIR / "agent.log"
FROZEN = getattr(sys, "frozen", False)
RES = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))


def log_to_file():
    f = open(LOG, "a", encoding="utf-8", buffering=1)
    sys.stdout = sys.stderr = f


# ------------------------------------------------------------------ настройки
def read_config():
    try:
        return json.loads(CONFIG.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_config(cfg):
    CONFIG.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


def setup_dialog(cfg):
    """Окно настройки. Возвращает новый cfg или None, если закрыли."""
    import tkinter as tk
    from tkinter import messagebox

    result = {}
    root = tk.Tk()
    root.title("AKKAIYN AI — настройка")
    root.configure(bg="#0b0f17")
    root.resizable(False, False)
    try:
        root.iconbitmap(str(RES / "icon.ico"))
    except Exception:
        pass
    fg, bg2 = "#e8edf6", "#121826"
    pad = {"padx": 18, "pady": (0, 4), "sticky": "w"}
    tk.Label(root, text="AKKAIYN AI", font=("Segoe UI", 16, "bold"), fg=fg, bg="#0b0f17").grid(row=0, column=0, padx=18, pady=(16, 2), sticky="w")
    tk.Label(root, text="Подключение этого компьютера к серверу", fg="#8a96ab", bg="#0b0f17").grid(row=1, column=0, padx=18, pady=(0, 12), sticky="w")
    tk.Label(root, text="Адрес сервера", fg=fg, bg="#0b0f17").grid(row=2, column=0, **pad)
    e_srv = tk.Entry(root, width=46, bg=bg2, fg=fg, insertbackground=fg, relief="flat")
    e_srv.insert(0, cfg.get("server") or DEFAULT_SERVER)
    e_srv.grid(row=3, column=0, padx=18, pady=(0, 10), ipady=6)
    tk.Label(root, text="Ключ агента (Личный кабинет → Мой компьютер)", fg=fg, bg="#0b0f17").grid(row=4, column=0, **pad)
    e_tok = tk.Entry(root, width=46, show="•", bg=bg2, fg=fg, insertbackground=fg, relief="flat")
    e_tok.insert(0, cfg.get("token", ""))
    e_tok.grid(row=5, column=0, padx=18, pady=(0, 10), ipady=6)
    v_auto = tk.BooleanVar(value=cfg.get("autostart", True))
    v_cmd = tk.BooleanVar(value=cfg.get("allow_commands", True))
    for i, (var, text) in enumerate([(v_auto, "Запускать вместе с Windows"),
                                     (v_cmd, "Разрешить команды PowerShell и запись файлов")]):
        tk.Checkbutton(root, text=text, variable=var, fg=fg, bg="#0b0f17", selectcolor=bg2,
                       activebackground="#0b0f17", activeforeground=fg).grid(row=6 + i, column=0, padx=14, sticky="w")

    def ok():
        srv, tok = e_srv.get().strip(), e_tok.get().strip()
        if not srv or not tok:
            messagebox.showwarning(APP_NAME, "Заполни адрес сервера и ключ агента.")
            return
        result.update(cfg, server=srv, token=tok, autostart=v_auto.get(), allow_commands=v_cmd.get())
        root.destroy()

    tk.Button(root, text="Сохранить и подключить", command=ok, bg="#9cc4ff", fg="#08111f",
              relief="flat", font=("Segoe UI", 10, "bold"), padx=12, pady=6).grid(row=8, column=0, padx=18, pady=16, sticky="e")
    root.bind("<Return>", lambda e: ok())
    e_tok.focus_set()
    root.eval("tk::PlaceWindow . center")
    root.mainloop()
    return result or None


# ------------------------------------------------------------------ Windows
def set_autostart(on):
    if not IS_WIN:
        return
    import winreg
    key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_SET_VALUE)
    try:
        if on:
            cmd = f'"{sys.executable}"' if FROZEN else f'"{sys.executable}" "{Path(__file__).resolve()}"'
            winreg.SetValueEx(key, APP_NAME, 0, winreg.REG_SZ, cmd + " --tray")
        else:
            try:
                winreg.DeleteValue(key, APP_NAME)
            except FileNotFoundError:
                pass
    finally:
        winreg.CloseKey(key)


def single_instance():
    """True, если это первый экземпляр программы."""
    if not IS_WIN:
        return True
    ctypes.windll.kernel32.CreateMutexW(None, False, "AKKAIYN_AI_SINGLE_INSTANCE")
    return ctypes.windll.kernel32.GetLastError() != 183  # ERROR_ALREADY_EXISTS


def open_panel(server):
    """Открывает панель отдельным окном (как приложение), без вкладок браузера."""
    url = server.rstrip("/") + "/?app=pc"
    if IS_WIN:
        cands = [shutil.which("msedge"),
                 r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                 r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                 shutil.which("chrome"),
                 r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                 str(Path(os.environ.get("LOCALAPPDATA", "")) / r"Google\Chrome\Application\chrome.exe")]
        for exe in cands:
            if exe and Path(exe).exists():
                subprocess.Popen([exe, f"--app={url}", "--window-size=1200,820"], creationflags=0x08000000)
                return
    webbrowser.open(url)


def restart():
    args = [sys.executable] + ([] if FROZEN else [str(Path(__file__).resolve())]) + ["--tray"]
    subprocess.Popen(args, creationflags=0x08000000 if IS_WIN else 0)
    os._exit(0)


# ------------------------------------------------------------------ трей
def tray_icon_image(online):
    from PIL import Image, ImageDraw
    try:
        img = Image.open(RES / "icon-64.png").convert("RGBA")
    except Exception:
        img = Image.new("RGBA", (64, 64), (11, 15, 23, 255))
        ImageDraw.Draw(img).ellipse((14, 14, 50, 50), fill=(232, 241, 255, 255))
    d = ImageDraw.Draw(img)
    d.ellipse((42, 42, 62, 62), fill=(76, 195, 138, 255) if online else (239, 107, 107, 255), outline=(11, 15, 23, 255), width=3)
    return img


def run_tray(cfg, agent):
    import pystray
    from pystray import Menu, MenuItem as Item

    def status_text(_):
        return agent.STATE.get("text", "")[:60]

    def toggle_autostart(icon, item):
        cfg["autostart"] = not cfg.get("autostart", True)
        save_config(cfg)
        set_autostart(cfg["autostart"])

    def settings(icon, item):
        new = setup_dialog(cfg)
        if new:
            save_config(new)
            set_autostart(new.get("autostart", True))
            icon.stop()
            restart()

    def quit_app(icon, item):
        icon.stop()
        os._exit(0)

    icon = pystray.Icon(APP_NAME, tray_icon_image(False), "AKKAIYN AI", menu=Menu(
        Item("Открыть AKKAIYN", lambda i, it: open_panel(cfg["server"]), default=True),
        Item(status_text, None, enabled=False),
        Menu.SEPARATOR,
        Item("Запускать вместе с Windows", toggle_autostart, checked=lambda it: cfg.get("autostart", True)),
        Item("Настройки…", settings),
        Item("Журнал агента", lambda i, it: os.startfile(str(LOG)) if IS_WIN else None),
        Menu.SEPARATOR,
        Item("Выход", quit_app),
    ))

    def watch():
        last = None
        while True:
            st = agent.STATE.get("status")
            if st != last:
                icon.icon = tray_icon_image(st == "online")
                icon.title = "AKKAIYN AI — " + ("ПК онлайн" if st == "online" else agent.STATE.get("text", ""))[:100]
                try:
                    icon.update_menu()
                except Exception:
                    pass
                if st == "auth_failed":
                    icon.notify("Сервер не принял ключ агента. Возьми новый в личном кабинете и открой «Настройки…».", "AKKAIYN AI")
                last = st
            threading.Event().wait(1.5)

    threading.Thread(target=watch, daemon=True).start()
    icon.run()


# ------------------------------------------------------------------ запуск
def selftest():
    """Проверка сборки: все модули на месте. Используется в GitHub Actions."""
    import agent  # noqa
    import mss, PIL, pyautogui, pyperclip, pystray, websockets, docx, pypdf, tkinter  # noqa
    if IS_WIN:
        import pywinauto, pygetwindow, winreg  # noqa
        from pywinauto import Desktop  # noqa
    out = {"ok": True, "version": agent.VERSION, "info": json.loads(agent.t_info({}))}
    try:
        text, img = agent.t_screenshot({})
        out["screenshot"] = text
    except Exception as e:
        out["screenshot_error"] = str(e)
    i = sys.argv.index("--selftest")
    target = sys.argv[i + 1] if len(sys.argv) > i + 1 else "selftest.json"
    Path(target).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")


def main():
    if "--selftest" in sys.argv:
        selftest()
        return
    if "--embedded" in sys.argv:
        # внутри приложения AKKAIYN AI (Electron): без трея и окон, настройки — из переменных окружения
        log_to_file()
        cfg = {**read_config(), "server": os.environ.get("AKKAIYN_SERVER") or DEFAULT_SERVER,
               "token": os.environ.get("AKKAIYN_KEY", "")}
        import agent
        agent.CONFIG_FILE = CONFIG
        asyncio.run(agent.main(cfg))
        return
    if FROZEN or "--tray" in sys.argv:
        log_to_file()
    if not single_instance():
        open_panel(read_config().get("server") or DEFAULT_SERVER)
        return
    cfg = read_config()
    if not cfg.get("server") or not cfg.get("token"):
        cfg = setup_dialog(cfg)
        if not cfg:
            return
        save_config(cfg)
        set_autostart(cfg.get("autostart", True))
        open_panel(cfg["server"])
    import agent
    agent.CONFIG_FILE = CONFIG
    threading.Thread(target=lambda: asyncio.run(agent.main(cfg)), daemon=True).start()
    run_tray(cfg, agent)


if __name__ == "__main__":
    main()
