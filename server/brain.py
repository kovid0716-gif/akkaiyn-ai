"""Мозг AKKAIYN: облачная модель через OpenAI-совместимый API (по умолчанию Groq)."""
import asyncio
import os
import re

import httpx

BASE_URL = os.environ.get("LLM_BASE_URL", "https://api.groq.com/openai/v1").rstrip("/")
API_KEY = os.environ.get("LLM_API_KEY") or os.environ.get("GROQ_API_KEY", "")
MODEL_ENV = (os.environ.get("LLM_MODEL") or "auto").strip()
VISION_ENV = (os.environ.get("LLM_VISION") or "auto").strip().lower()

# Порядок выбора модели, если LLM_MODEL=auto: сначала модели со зрением и навыками.
PREFER = ["qwen/qwen3.", "meta-llama/llama-4-maverick", "meta-llama/llama-4-scout",
          "openai/gpt-oss-120b", "llama-3.3-70b", "moonshotai/kimi-k2", "qwen/qwen3"]
SKIP = ("guard", "whisper", "tts", "orpheus", "prompt", "compound", "distil", "embed")
VISION_HINTS = ("qwen3.", "llama-4", "vision", "-vl", "vl-", "muse")
THINK_RE = re.compile(r"<think>.*?</think>", re.S)


class BrainError(Exception):
    pass


class LimitError(BrainError):
    """Лимит провайдера исчерпан; reset_in — через сколько секунд он сбросится (если известно)."""
    def __init__(self, text, reset_in=None, kind="provider"):
        super().__init__(text)
        self.reset_in = reset_in
        self.kind = kind


class TooLarge(BrainError):
    """Запрос не влезает в лимит токенов модели; limit — сколько токенов можно (если известно)."""
    def __init__(self, text, limit=None, requested=None):
        super().__init__(text)
        self.limit = limit
        self.requested = requested


class VisionUnsupported(Exception):
    pass


def parse_duration(v):
    """'2m59.56s' / '7.66s' / '1h2m3s' / '120ms' -> секунды."""
    if not v:
        return None
    total, num = 0.0, ""
    i = 0
    v = str(v).strip()
    try:
        return float(v)
    except ValueError:
        pass
    while i < len(v):
        c = v[i]
        if c.isdigit() or c == ".":
            num += c
        else:
            unit = c
            if v[i:i + 2] == "ms":
                unit, i = "ms", i + 1
            mult = {"h": 3600, "m": 60, "s": 1, "ms": 0.001}.get(unit)
            if mult is None or not num:
                return None
            total += float(num) * mult
            num = ""
        i += 1
    return total


class Brain:
    def __init__(self):
        self.model = None
        self.vision = False
        # последние известные лимиты провайдера (из заголовков ответа Groq)
        self.limits = {}
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(120, connect=20))

    def _headers(self):
        return {"Authorization": f"Bearer {API_KEY}"}

    async def ensure_model(self):
        if self.model:
            return self.model
        if not API_KEY:
            raise BrainError("На сервере не задан LLM_API_KEY. Добавь ключ Groq в Environment на Render.")
        if MODEL_ENV.lower() != "auto":
            self.model = MODEL_ENV
        else:
            try:
                r = await self.client.get(f"{BASE_URL}/models", headers=self._headers())
            except httpx.HTTPError as e:
                raise BrainError(f"Не удалось связаться с {BASE_URL}: {e}")
            if r.status_code == 401:
                raise BrainError("Ключ LLM_API_KEY не подходит (ошибка 401).")
            if r.status_code >= 400:
                raise BrainError(f"Список моделей недоступен: {r.status_code} {r.text[:200]}")
            ids = [m.get("id", "") for m in r.json().get("data", []) if m.get("active", True)]
            ids = [i for i in ids if i and not any(s in i.lower() for s in SKIP)]
            if not ids:
                raise BrainError("Провайдер не вернул ни одной подходящей модели.")
            pick = None
            for p in PREFER:
                cand = sorted(i for i in ids if p in i.lower())
                if cand:
                    pick = cand[-1]
                    break
            self.model = pick or sorted(ids)[-1]
        if VISION_ENV in ("1", "true", "yes", "on"):
            self.vision = True
        elif VISION_ENV in ("0", "false", "no", "off"):
            self.vision = False
        else:
            self.vision = any(h in self.model.lower() for h in VISION_HINTS)
        return self.model

    def _read_limits(self, h):
        def num(k):
            try:
                return int(float(h.get(k)))
            except (TypeError, ValueError):
                return None
        lim = {
            "requests_limit": num("x-ratelimit-limit-requests"),      # в сутки
            "requests_left": num("x-ratelimit-remaining-requests"),
            "requests_reset": parse_duration(h.get("x-ratelimit-reset-requests")),
            "tokens_limit": num("x-ratelimit-limit-tokens"),          # в минуту
            "tokens_left": num("x-ratelimit-remaining-tokens"),
            "tokens_reset": parse_duration(h.get("x-ratelimit-reset-tokens")),
        }
        if any(v is not None for v in lim.values()):
            import time as _t
            lim["at"] = _t.time()
            self.limits = lim

    async def chat(self, messages, tools):
        """Возвращает сообщение ассистента (dict с content и, возможно, tool_calls)."""
        await self.ensure_model()
        body = {"model": self.model, "messages": messages, "temperature": 0.3, "max_tokens": 2048}
        if tools:
            body["tools"] = tools
            body["tool_choice"] = "auto"
        bad_tool_retry = False
        for attempt in range(4):
            try:
                r = await self.client.post(f"{BASE_URL}/chat/completions", json=body, headers=self._headers())
            except httpx.HTTPError as e:
                if attempt < 2:
                    await asyncio.sleep(3)
                    continue
                raise BrainError(f"Модель не ответила: {e}")
            self._read_limits(r.headers)
            if r.status_code == 429 and "reduce your message size" in r.text.lower():
                import re as _re
                m = _re.search(r"Limit (\d+), Requested (\d+)", r.text)
                raise TooLarge("Запрос слишком большой для модели.",
                               int(m.group(1)) if m else None, int(m.group(2)) if m else None)
            if r.status_code == 429:
                wait = r.headers.get("retry-after")
                try:
                    wait = min(float(wait), 30.0)
                except (TypeError, ValueError):
                    wait = 6.0
                try:
                    ra = float(r.headers.get("retry-after"))
                except (TypeError, ValueError):
                    ra = None
                daily = (self.limits.get("requests_left") == 0) or "per day" in r.text.lower() or "rpd" in r.text.lower() \
                    or "tpd" in r.text.lower()
                if attempt < 3 and not daily and (ra is None or ra <= 30):
                    await asyncio.sleep(wait)
                    continue
                reset = ra or (self.limits.get("requests_reset") if daily else self.limits.get("tokens_reset")) or 60
                raise LimitError("Общий лимит ИИ исчерпан" + (" на сегодня." if daily else " на эту минуту."),
                                 reset_in=reset, kind="provider_day" if daily else "provider_min")
            if r.status_code == 413 or (r.status_code in (400, 429) and "reduce your message size" in r.text.lower()):
                import re as _re
                m = _re.search(r"Limit (\d+), Requested (\d+)", r.text)
                raise TooLarge("Запрос слишком большой для модели.",
                               int(m.group(1)) if m else None, int(m.group(2)) if m else None)
            if r.status_code == 400:
                text = r.text.lower()
                if "image" in text or "vision" in text or "multimodal" in text or "content must be a string" in text:
                    raise VisionUnsupported(r.text[:300])
                if "tool_use_failed" in text or "failed to call a function" in text:
                    if not bad_tool_retry:
                        bad_tool_retry = True
                        continue
                    return {"role": "assistant", "content": "Не получилось правильно вызвать инструмент. Переформулируй задачу, пожалуйста."}
            if r.status_code >= 400:
                raise BrainError(f"ИИ временно недоступен (код {r.status_code}). Попробуй ещё раз через минуту.")
            msg = r.json()["choices"][0]["message"]
            out = {"role": "assistant", "content": THINK_RE.sub("", msg.get("content") or "").strip()}
            if msg.get("tool_calls"):
                out["tool_calls"] = [
                    {"id": c["id"], "type": "function",
                     "function": {"name": c["function"]["name"], "arguments": c["function"].get("arguments") or "{}"}}
                    for c in msg["tool_calls"]
                ]
            return out
        raise BrainError("Модель не ответила после нескольких попыток.")
