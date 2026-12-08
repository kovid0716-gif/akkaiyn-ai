"""Значки приложения Android из agent/icon-256.png (запускается в GitHub Actions)."""
from pathlib import Path
from PIL import Image

src = Image.open(Path(__file__).resolve().parent.parent / "agent" / "icon-256.png").convert("RGBA")
for name, size in {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}.items():
    d = Path(__file__).resolve().parent / "app" / "src" / "main" / "res" / f"mipmap-{name}"
    d.mkdir(parents=True, exist_ok=True)
    src.resize((size, size), Image.LANCZOS).save(d / "ic_launcher.png")
print("значки готовы")
