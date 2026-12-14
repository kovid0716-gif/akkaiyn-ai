"""Мозг AKKAIYN: несколько бесплатных провайдеров с OpenAI-совместимым API и автоматическим переключением.

Порядок: Groq → Cerebras → Gemini → NVIDIA → OpenRouter (подключены только те, для которых задан ключ).
Когда у провайдера кончается лимит или он не отвечает, запрос сразу уходит следующему,
а этот провайдер «отдыхает», пока его лимит не сбросится.

Переменные окружения:
  LLM_API_KEY / LLM_BASE_URL / LLM_MODEL / LLM_VISION — основной провайдер (по умолчанию Groq)
  CEREBRAS_API_KEY  [CEREBRAS_MODEL]
  GEMINI_API_KEY    [GEMINI_MODEL]
  OPENROUTER_API_KEY [OPENROUTER_MODEL]
  NVIDIA_API_KEY    [NVIDIA_MODEL]       (build.nvidia.com)
  OWN_LLM_URL / OWN_LLM_KEY             своя модель на HF Space, например https://alex-2023-akkaiyn-ai-server.hf.space
  LLM_ORDER=groq,cerebras,gemini,openrouter — свой порядок (необязательно)
"""
import asyncio
import json
import os
import re
import time

import httpx

THINK_RE = re.compile(r"<think>.*?</think>", re.S)
SKIP_COMMON = ("guard", "whisper", "tts", "orpheus", "prompt", "compound", "distil", "embed", "audio",
               "image-generation", "-image", "live", "transcribe", "moderation", "aqa", "imagen", "veo")


class BrainError(Exception):
    pass


class LimitError(BrainError):
    """Лимит исчерпан; reset_in — через сколько секунд он сбросится (если известно)."""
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


class _StreamFailed(Exception):
    """Потоковый запрос вернул ошибку: дальше её разбирает общий код по готовому ответу."""
    def __init__(self, response):
        super().__init__(response.status_code)
        self.response = response


def visible_text(full):
    """Текст для показа во время стриминга: без блоков <think>, в том числе ещё не закрытого."""
    text = THINK_RE.sub("", full)
    i = text.find("<think>")
    return (text[:i] if i >= 0 else text).strip()


def parse_duration(v):
    """'2m59.56s' / '7.66s' / '1h2m3s' / '120ms' -> секунды."""
    if not v:
        return None
    v = str(v).strip()
    try:
        return float(v)
    except ValueError:
        pass
    total, num, i = 0.0, "", 0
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


def has_images(messages):
    return any(isinstance(m.get("content"), list) and any(p.get("type") == "image_url" for p in m["content"])
               for m in messages)


class Provider:
    """Один провайдер с OpenAI-совместимым API."""

    def __init__(self, name, base_url, key, model_env="auto", vision_env="auto", prefer=(), skip=(),
                 vision_hints=(), input_budget=5600, extra_headers=None, model_filter=None):
        self.name = name
        self.base = base_url.rstrip("/")
        self.key = key
        self.model_env = (model_env or "auto").strip()
        self.vision_env = (vision_env or "auto").strip().lower()
        self.prefer = prefer
        self.skip = SKIP_COMMON + tuple(skip)
        self.vision_hints = vision_hints
        self.input_budget = input_budget
        self.extra_headers = extra_headers or {}
        self.model_filter = model_filter
        self.model = None
        self.vision = False
        self.limits = {}
        self.cool_until = 0.0
        self.last_error = ""
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(120, connect=20))

    def available(self):
        return time.time() >= self.cool_until

    def cool(self, seconds, why):
        self.cool_until = max(self.cool_until, time.time() + max(5, seconds))
        self.last_error = why

    async def _gradio_chat(self, body):
        """Своя модель на HF Space (ZeroGPU пускает только Gradio API): /gradio_api/call/chat."""
        import json as _json
        r = await self.client.post(f"{self.base}/gradio_api/call/chat",
                                   json={"data": [_json.dumps(body, ensure_ascii=False), self.key]})
        if r.status_code >= 400:
            return httpx.Response(503 if r.status_code >= 500 else r.status_code, text=r.text)
        eid = r.json().get("event_id")
        res = await self.client.get(f"{self.base}/gradio_api/call/chat/{eid}")
        event, data = "", None
        for line in res.text.splitlines():
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:") and event == "complete":
                data = line[5:].strip()
        if data is None:
            return httpx.Response(503, text="Space не ответил: " + res.text[-300:])
        out = _json.loads(_json.loads(data)[0])
        return httpx.Response(int(out.get("status", 500)), json=out.get("body") or {})

    def _headers(self):
        return {"Authorization": f"Bearer {self.key}", **self.extra_headers}

    async def ensure_model(self):
        if self.model:
            return self.model
        if self.model_env.lower() != "auto":
            self.model = self.model_env
            vision_auto = any(h in self.model.lower() for h in self.vision_hints)
        else:
            try:
                r = await self.client.get(f"{self.base}/models", headers=self._headers())
            except httpx.HTTPError as e:
                raise BrainError(f"{self.name}: нет связи ({e})")
            if r.status_code in (401, 403):
                self.cool(3600, "ключ не подходит")
                raise BrainError(f"{self.name}: ключ не подходит ({r.status_code}).")
            if r.status_code >= 400:
                raise BrainError(f"{self.name}: список моделей недоступен ({r.status_code}).")
            data = r.json()
            items = data.get("data") or data.get("models") or []
            cands = []
            for m in items:
                mid = (m.get("id") or m.get("name") or "").replace("models/", "")
                if not mid or m.get("active") is False or any(s in mid.lower() for s in self.skip):
                    continue
                if self.model_filter and not self.model_filter(m, mid):
                    continue
                cands.append((mid, m))
            if not cands:
                raise BrainError(f"{self.name}: нет подходящей модели.")
            pick = None
            for p in self.prefer:
                found = sorted(mid for mid, _ in cands if p in mid.lower())
                if found:
                    pick = found[-1]
                    break
            self.model = pick or sorted(mid for mid, _ in cands)[-1]
            meta = dict(cands).get(self.model, {})
            mods = (meta.get("architecture") or {}).get("input_modalities") or []
            vision_auto = "image" in mods or any(h in self.model.lower() for h in self.vision_hints)
        if self.vision_env in ("1", "true", "yes", "on"):
            self.vision = True
        elif self.vision_env in ("0", "false", "no", "off"):
            self.vision = False
        else:
            self.vision = vision_auto
        return self.model

    def _read_limits(self, h):
        def num(k):
            try:
                return int(float(h.get(k)))
            except (TypeError, ValueError):
                return None
        lim = {
            "requests_limit": num("x-ratelimit-limit-requests"),
            "requests_left": num("x-ratelimit-remaining-requests"),
            "requests_reset": parse_duration(h.get("x-ratelimit-reset-requests")),
            "tokens_limit": num("x-ratelimit-limit-tokens"),
            "tokens_left": num("x-ratelimit-remaining-tokens"),
            "tokens_reset": parse_duration(h.get("x-ratelimit-reset-tokens")),
        }
        if any(v is not None for v in lim.values()):
            lim["at"] = time.time()
            self.limits = lim

    async def _stream(self, body, on_delta):
        """Потоковый ответ (stream=True): текст отдаём в on_delta по мере генерации, вызовы инструментов собираем."""
        async with self.client.stream("POST", f"{self.base}/chat/completions", json={**body, "stream": True},
                                      headers=self._headers()) as r:
            self._read_limits(r.headers)
            if r.status_code != 200:
                await r.aread()
                raise _StreamFailed(r)
            full, shown, reasoning, calls = "", "", [], {}
            async for line in r.aiter_lines():
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                try:
                    chunk = json.loads(data)
                except ValueError:
                    continue
                if chunk.get("error"):   # ошибка посреди потока (например, tool_use_failed у Groq)
                    err = chunk["error"]
                    code = err.get("code") if isinstance(err, dict) else None
                    status = code if isinstance(code, int) and code >= 400 else 400
                    raise _StreamFailed(httpx.Response(status, text=json.dumps(chunk, ensure_ascii=False)))
                for ch in chunk.get("choices") or []:
                    d = ch.get("delta") or {}
                    rc = d.get("reasoning_content") or d.get("reasoning")
                    if rc:
                        reasoning.append(str(rc))
                    if d.get("content"):
                        full += d["content"]
                        vis = visible_text(full)
                        if vis != shown:
                            shown = vis
                            await on_delta(vis)
                    for tc in d.get("tool_calls") or []:
                        slot = calls.setdefault(tc.get("index", len(calls)), {"id": None, "name": "", "args": ""})
                        if tc.get("id"):
                            slot["id"] = tc["id"]
                        f = tc.get("function") or {}
                        if f.get("name"):
                            slot["name"] += f["name"]
                        if f.get("arguments"):
                            slot["args"] += f["arguments"]
        msg = {"content": full}
        if reasoning:
            msg["reasoning_content"] = "".join(reasoning)
        if calls:
            msg["tool_calls"] = [{"id": c["id"], "function": {"name": c["name"], "arguments": c["args"]}}
                                 for _, c in sorted(calls.items()) if c["name"]]
        return msg

    async def chat(self, messages, tools, effort="balanced", on_delta=None):
        await self.ensure_model()
        clean = []
        for m in messages:
            if any(k.startswith("_") for k in m):
                m = {k: v for k, v in m.items() if not k.startswith("_")}
                rc = messages[len(clean)].get("_rc")
                if rc and messages[len(clean)].get("_rc_by") == self.name:
                    m["reasoning_content"] = rc
            clean.append(m)
        eff = effort if effort in ("fast", "balanced", "deep") else "balanced"
        temp = {"fast": 0.2, "balanced": 0.3, "deep": 0.35}[eff]
        default_max = {"fast": 1024, "balanced": 2048, "deep": 4096}[eff]
        max_tok = min(default_max, getattr(self, "max_tokens", default_max)) if hasattr(self, "max_tokens") else default_max
        body = {"model": self.model, "messages": clean, "temperature": temp,
                "max_tokens": max_tok}
        if tools:
            body["tools"] = tools
            body["tool_choice"] = "auto"
        bad_tool_retry = False
        stream = on_delta is not None and not getattr(self, "gradio", False)
        for attempt in range(3):
            streamed = None
            try:
                if getattr(self, "gradio", False):
                    r = await self._gradio_chat(body)
                elif stream:
                    try:
                        streamed = await self._stream(body, on_delta)
                    except _StreamFailed as e:
                        r = e.response
                else:
                    r = await self.client.post(f"{self.base}/chat/completions", json=body, headers=self._headers())
            except httpx.HTTPError as e:
                if attempt < 1:
                    await asyncio.sleep(2)
                    continue
                raise BrainError(f"{self.name}: не ответил ({e.__class__.__name__})")
            if streamed is not None:
                return self._message(streamed)
            self._read_limits(r.headers)
            low = r.text.lower()
            if r.status_code == 413 or "reduce your message size" in low or "context_length_exceeded" in low \
                    or "maximum context length" in low:
                m = re.search(r"Limit (\d+), Requested (\d+)", r.text)
                raise TooLarge(f"{self.name}: запрос слишком большой.",
                               int(m.group(1)) if m else None, int(m.group(2)) if m else None)
            if r.status_code == 429 or (r.status_code == 503 and "quota" in low):
                try:
                    ra = float(r.headers.get("retry-after"))
                except (TypeError, ValueError):
                    ra = None
                daily = self.limits.get("requests_left") == 0 or any(
                    s in low for s in ("per day", "rpd", "tpd", "daily", "perday", "free-models-per-day"))
                reset = ra or (self.limits.get("requests_reset") if daily else self.limits.get("tokens_reset")) \
                    or (3600 if daily else 60)
                raise LimitError(f"{self.name}: лимит" + (" на сегодня." if daily else " на минуту."),
                                 reset_in=reset, kind="provider_day" if daily else "provider_min")
            if r.status_code in (401, 403):
                self.cool(3600, "ключ не подходит")
                raise BrainError(f"{self.name}: ключ не подходит ({r.status_code}).")
            if r.status_code in (400, 422):
                if any(s in low for s in ("image", "vision", "multimodal", "content must be a string")) \
                        and has_images(messages):
                    raise VisionUnsupported(r.text[:300])
                if "tool_use_failed" in low or "failed to call a function" in low:
                    if not bad_tool_retry:
                        bad_tool_retry = True
                        continue
                    return {"role": "assistant",
                            "content": "Не получилось правильно вызвать инструмент. Переформулируй задачу, пожалуйста."}
            if r.status_code >= 400:
                raise BrainError(f"{self.name}: ошибка {r.status_code}")
            try:
                msg = r.json()["choices"][0]["message"]
            except (ValueError, KeyError, IndexError):
                raise BrainError(f"{self.name}: пустой ответ")
            return self._message(msg)
        raise BrainError(f"{self.name}: не ответил после нескольких попыток.")

    def _message(self, msg):
        out = {"role": "assistant", "content": THINK_RE.sub("", msg.get("content") or "").strip()}
        if msg.get("tool_calls") and msg.get("reasoning_content"):
            out["_rc"] = str(msg["reasoning_content"])[:6000]
            out["_rc_by"] = self.name
        if msg.get("tool_calls"):
            out["tool_calls"] = [
                {"id": c.get("id") or f"call_{i}_{int(time.time() * 1000)}", "type": "function",
                 "function": {"name": c["function"]["name"], "arguments": c["function"].get("arguments") or "{}"}}
                for i, c in enumerate(msg["tool_calls"])
            ]
        return out


def _or_free(m, mid):
    """OpenRouter: только бесплатные модели, умеющие вызывать инструменты."""
    return mid.endswith(":free") and "tools" in (m.get("supported_parameters") or [])


def _split_keys(raw):
    return [k.strip() for k in str(raw or "").split(",") if k.strip()]


def build_providers():
    env = os.environ.get
    found = {}
    main_keys = _split_keys(env("LLM_API_KEY") or env("GROQ_API_KEY", ""))
    if main_keys:
        base = env("LLM_BASE_URL", "https://api.groq.com/openai/v1")
        label = "Groq" if "groq" in base else "Основной"
        found["groq"] = [
            Provider(
                f"{label}" if i == 0 else f"{label} #{i + 1}", base, k, env("LLM_MODEL"), env("LLM_VISION"),
                prefer=("qwen/qwen3.", "meta-llama/llama-4-maverick", "meta-llama/llama-4-scout", "openai/gpt-oss-120b",
                        "llama-3.3-70b", "moonshotai/kimi-k2", "qwen/qwen3"),
                vision_hints=("qwen3.", "llama-4", "vision", "-vl", "vl-"),
                input_budget=int(env("LLM_INPUT_BUDGET", "5600")))
            for i, k in enumerate(main_keys)
        ]
    if env("CEREBRAS_API_KEY"):
        found["cerebras"] = [
            Provider(
                "Cerebras" if i == 0 else f"Cerebras #{i + 1}",
                env("CEREBRAS_BASE_URL", "https://api.cerebras.ai/v1"), k,
                env("CEREBRAS_MODEL"), env("CEREBRAS_VISION"),
                prefer=("gpt-oss-120b", "qwen-3-235b", "qwen-3-32b", "llama-4-maverick", "llama-4-scout", "llama-3.3-70b",
                        "zai-glm"),
                vision_hints=("llama-4", "vision", "-vl"),
                input_budget=int(env("CEREBRAS_INPUT_BUDGET", "24000")))
            for i, k in enumerate(_split_keys(env("CEREBRAS_API_KEY")))
        ]
    if env("GEMINI_API_KEY"):
        found["gemini"] = [
            Provider(
                "Gemini" if i == 0 else f"Gemini #{i + 1}",
                env("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/openai"),
                k, env("GEMINI_MODEL"), env("GEMINI_VISION", "1"),
                prefer=("gemini-3.5-flash", "gemini-3-flash", "gemini-2.5-flash", "gemini-flash-latest"),
                skip=("lite", "thinking", "learnlm", "gemma", "computer-use", "robotics", "deep-research", "nano",
                      "-exp", "native"),
                vision_hints=("gemini",),
                input_budget=int(env("GEMINI_INPUT_BUDGET", "30000")))
            for i, k in enumerate(_split_keys(env("GEMINI_API_KEY")))
        ]
    if env("OPENROUTER_API_KEY"):
        found["openrouter"] = [
            Provider(
                "OpenRouter" if i == 0 else f"OpenRouter #{i + 1}",
                env("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"), k,
                env("OPENROUTER_MODEL"), env("OPENROUTER_VISION"),
                prefer=("qwen/qwen3", "meta-llama/llama-4-maverick", "deepseek/deepseek-chat", "openai/gpt-oss-120b",
                        "google/gemini", "mistralai/mistral-small", "meta-llama/llama-3.3-70b"),
                vision_hints=("llama-4", "vision", "-vl", "gemini"),
                input_budget=int(env("OPENROUTER_INPUT_BUDGET", "16000")),
                extra_headers={"HTTP-Referer": "https://akkaiyn-ai.onrender.com", "X-Title": "AKKAIYN AI"},
                model_filter=None if env("OPENROUTER_MODEL") else _or_free)
            for i, k in enumerate(_split_keys(env("OPENROUTER_API_KEY")))
        ]
    if env("NVIDIA_API_KEY"):
        found["nvidia"] = [
            Provider(
                "NVIDIA" if i == 0 else f"NVIDIA #{i + 1}",
                env("NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1"), k,
                env("NVIDIA_MODEL"), env("NVIDIA_VISION"),
                prefer=("mistral-large-4", "kimi-k3", "minimax-m3", "nemotron-3.5-super-vl", "step-5", "glm-5",
                        "meta/llama-4-maverick", "qwen/qwen3-235b", "openai/gpt-oss-120b", "moonshotai/kimi-k2",
                        "deepseek-ai/deepseek-v3", "meta/llama-3.3-70b-instruct", "mistralai/mistral-medium"),
                skip=("reward", "safety", "nemoguard", "retriever", "rerank", "parse", "clip", "ocdr", "paddle",
                      "deplot", "kosmos", "fuyu", "neva", "vila", "cosmos", "esm", "genmol", "molmim", "diffdock",
                      "nv-embed", "bge", "arctic-embed", "coder", "base", "chatqa", "translate", "detector",
                      "flux", "wan2", "parakeet", "riva", "kumo", "pose", "proteina", "gliner", "ising"),
                vision_hints=("llama-4", "vision", "-vl", "mistral-large-4", "minimax-m3", "step-5", "glm-5"),
                input_budget=int(env("NVIDIA_INPUT_BUDGET", "16000")))
            for i, k in enumerate(_split_keys(env("NVIDIA_API_KEY")))
        ]
    own_url = env("OWN_LLM_URL") or "https://alex-2023-akkaiyn-ai-server.hf.space"
    if own_url:
        # своя модель на Hugging Face Space (Qwen, llama.cpp): запасная или основная модель AKKAIYN
        own = Provider(
            "AKKAIYN", own_url.rstrip("/").removesuffix("/chat/completions"),
            env("OWN_LLM_KEY") or "none", env("OWN_LLM_MODEL", "own"), env("OWN_LLM_VISION", "1"),
            input_budget=int(env("OWN_LLM_INPUT_BUDGET", "9000")))
        own.client = httpx.AsyncClient(timeout=httpx.Timeout(900, connect=30))
        own.max_tokens = int(env("OWN_LLM_MAX_TOKENS", "700"))
        own.gradio = ".hf.space" in own.base and "/v1" not in own.base  # Space на ZeroGPU: через Gradio API
        found["own"] = [own]
    if env("LLM_ONLY_OWN", "0") == "1" and "own" in found:
        return found["own"]
    order = [s.strip().lower() for s in env("LLM_ORDER", "groq,cerebras,gemini,nvidia,openrouter,own").split(",") if s.strip()]
    out = []
    for k in order:
        if k in found:
            out.extend(found[k])
    for k, lst in found.items():
        if k not in order:
            out.extend(lst)
    return out


class Brain:
    """Роутер: отдаёт запрос первому свободному провайдеру, при лимите — следующему."""

    def __init__(self):
        self.providers = build_providers()
        self.current = self.providers[0] if self.providers else None
        self._vision_known = None

    # --- совместимость со старым интерфейсом
    @property
    def model(self):
        return self.current.model if self.current else None

    @property
    def vision(self):
        if self._vision_known is not None:
            return self._vision_known
        return any(p.vision for p in self.providers if p.model) or \
            any(p.vision_env in ("1", "true", "yes", "on") for p in self.providers)

    @vision.setter
    def vision(self, value):
        # старый код ставил brain.vision=False, если модель не видит картинки — теперь это решается по провайдерам
        if value is False and not any(p.vision for p in self.providers):
            self._vision_known = False

    @property
    def limits(self):
        return self.current.limits if self.current else {}

    def input_budget(self):
        p = self.pick(False)
        return p.input_budget if p else 5600

    def status(self):
        now = time.time()
        return [{"n": i + 1, "ok": p.available(), "wait": max(0, int(p.cool_until - now)),
                 "vision": p.vision} for i, p in enumerate(self.providers)]

    def pick(self, need_vision):
        for p in self.providers:
            if p.available() and (not need_vision or p.vision or not p.model):
                return p
        return None

    async def ensure_model(self):
        if not self.providers:
            raise BrainError("На сервере не задан ни один ключ ИИ (LLM_API_KEY, CEREBRAS_API_KEY, GEMINI_API_KEY "
                             "или OPENROUTER_API_KEY).")
        for p in self.providers:
            try:
                await p.ensure_model()
                return p.model
            except BrainError as e:
                p.cool(120, str(e))
        raise BrainError("Ни один провайдер ИИ сейчас недоступен.")

    async def chat(self, messages, tools, effort="balanced", on_delta=None):
        if not self.providers:
            await self.ensure_model()
        need_vision = has_images(messages)
        too_large, limit_errs, other_errs = None, [], []
        tried = set()
        for _ in range(len(self.providers) * 2):
            p = next((x for x in self.providers if id(x) not in tried and x.available()
                      and (not need_vision or x.vision or not x.model)), None)
            if p is None:
                break
            tried.add(id(p))
            try:
                await p.ensure_model()
                if need_vision and not p.vision:
                    continue
                out = await p.chat(messages, tools, effort=effort, on_delta=on_delta)
                self.current = p
                return out
            except LimitError as e:
                p.cool(e.reset_in or 60, str(e))
                limit_errs.append(e)
            except TooLarge as e:
                too_large = too_large or e      # другой провайдер с большим лимитом может справиться
            except VisionUnsupported:
                p.vision = False
            except BrainError as e:
                if p.available():
                    p.cool(60, str(e))
                other_errs.append(e)
        if need_vision and not any(p.vision for p in self.providers):
            raise VisionUnsupported("ни один провайдер не видит картинки")
        if too_large:
            raise too_large
        if limit_errs or all(not p.available() for p in self.providers):
            waits = [p.cool_until - time.time() for p in self.providers]
            reset = max(5, int(min(waits))) if waits else 60
            daily = all(getattr(e, "kind", "") == "provider_day" for e in limit_errs) and limit_errs
            msg = ("Модель AKKAIYN сейчас занята или загружается. Попробуй через минуту." if len(self.providers) == 1
                   else "Общий лимит ИИ исчерпан" + (" на сегодня." if daily else " у всех провайдеров."))
            raise LimitError(msg,
                             reset_in=reset, kind="provider_day" if daily else "provider_min")
        if other_errs:
            raise BrainError("ИИ временно недоступен. Попробуй ещё раз через минуту.")
        raise BrainError("Не удалось получить ответ ИИ.")
