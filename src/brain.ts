const THINK_RE = /<think>[\s\S]*?<\/think>/g;
const SKIP_COMMON = [
  "guard",
  "whisper",
  "tts",
  "orpheus",
  "prompt",
  "compound",
  "distil",
  "embed",
  "audio",
  "image-generation",
  "-image",
  "live",
  "transcribe",
  "moderation",
  "aqa",
  "imagen",
  "veo",
];

export class BrainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrainError";
  }
}

export class LimitError extends BrainError {
  resetIn: number | null;
  kind: string;
  constructor(text: string, resetIn: number | null = null, kind = "provider") {
    super(text);
    this.name = "LimitError";
    this.resetIn = resetIn;
    this.kind = kind;
  }
}

export class TooLarge extends BrainError {
  limit: number | null;
  requested: number | null;
  constructor(text: string, limit: number | null = null, requested: number | null = null) {
    super(text);
    this.name = "TooLarge";
    this.limit = limit;
    this.requested = requested;
  }
}

export class VisionUnsupported extends Error {
  constructor(message = "") {
    super(message);
    this.name = "VisionUnsupported";
  }
}

export function parseDuration(v: string | null | undefined): number | null {
  if (!v) return null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  let total = 0;
  let num = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if ((c >= "0" && c <= "9") || c === ".") {
      num += c;
    } else {
      let unit = c;
      if (s.slice(i, i + 2) === "ms") {
        unit = "ms";
        i++;
      }
      const mult = ({ h: 3600, m: 60, s: 1, ms: 0.001 } as Record<string, number>)[unit];
      if (!mult || !num) return null;
      total += parseFloat(num) * mult;
      num = "";
    }
  }
  return total;
}

export interface ChatMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  tool_calls?: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  photo?: boolean;
  _rc?: string;
  _rc_by?: string;
  reasoning_content?: string;
}

export interface LimitsInfo {
  requests_limit?: number | null;
  requests_left?: number | null;
  requests_reset?: number | null;
  tokens_limit?: number | null;
  tokens_left?: number | null;
  tokens_reset?: number | null;
  at?: number;
}

export function hasImages(messages: ChatMessage[]): boolean {
  return messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url")
  );
}

interface ProviderOpts {
  name: string;
  baseUrl: string;
  key: string;
  modelEnv?: string;
  visionEnv?: string;
  prefer?: string[];
  skip?: string[];
  visionHints?: string[];
  inputBudget?: number;
  extraHeaders?: Record<string, string>;
  modelFilter?: ((m: Record<string, unknown>, mid: string) => boolean) | null;
  timeoutMs?: number;
  maxTokens?: number;
  gradio?: boolean;
}

export class Provider {
  name: string;
  base: string;
  key: string;
  modelEnv: string;
  visionEnv: string;
  prefer: string[];
  skip: string[];
  visionHints: string[];
  inputBudget: number;
  extraHeaders: Record<string, string>;
  modelFilter: ((m: Record<string, unknown>, mid: string) => boolean) | null;
  model: string | null = null;
  vision = false;
  limits: LimitsInfo = {};
  coolUntil = 0;
  lastError = "";
  timeoutMs: number;
  maxTokens: number;
  gradio: boolean;

  constructor(opts: ProviderOpts) {
    this.name = opts.name;
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.key = opts.key;
    this.modelEnv = (opts.modelEnv || "auto").trim();
    this.visionEnv = (opts.visionEnv || "auto").trim().toLowerCase();
    this.prefer = opts.prefer ?? [];
    this.skip = [...SKIP_COMMON, ...(opts.skip ?? [])];
    this.visionHints = opts.visionHints ?? [];
    this.inputBudget = opts.inputBudget ?? 5600;
    this.extraHeaders = opts.extraHeaders ?? {};
    this.modelFilter = opts.modelFilter ?? null;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.maxTokens = opts.maxTokens ?? 2048;
    this.gradio = opts.gradio ?? false;
  }

  available(): boolean {
    return Date.now() / 1000 >= this.coolUntil;
  }

  cool(seconds: number, why: string): void {
    this.coolUntil = Math.max(this.coolUntil, Date.now() / 1000 + Math.max(5, seconds));
    this.lastError = why;
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.key}`,
      "Content-Type": "application/json",
      ...this.extraHeaders,
    };
  }

  private async gradioChat(body: unknown): Promise<{ status: number; headers: Headers; text: string; json: () => unknown }> {
    const r = await fetch(`${this.base}/gradio_api/call/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: [JSON.stringify(body), this.key] }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (r.status >= 400) {
      const txt = await r.text();
      return { status: r.status >= 500 ? 503 : r.status, headers: r.headers, text: txt, json: () => ({}) };
    }
    const ej = (await r.json()) as { event_id?: string };
    const res = await fetch(`${this.base}/gradio_api/call/chat/${ej.event_id}`, {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const resText = await res.text();
    let event = "";
    let data: string | null = null;
    for (const line of resText.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:") && event === "complete") data = line.slice(5).trim();
    }
    if (data === null) {
      return { status: 503, headers: res.headers, text: "Space не ответил: " + resText.slice(-300), json: () => ({}) };
    }
    const parsedOuter = JSON.parse(data) as string[];
    const out = JSON.parse(parsedOuter[0]) as { status?: number; body?: unknown };
    return {
      status: Number(out.status || 500),
      headers: res.headers,
      text: JSON.stringify(out.body ?? {}),
      json: () => out.body ?? {},
    };
  }

  async ensureModel(): Promise<string> {
    if (this.model) return this.model;
    let visionAuto = false;
    if (this.modelEnv.toLowerCase() !== "auto") {
      this.model = this.modelEnv;
      visionAuto = this.visionHints.some((h) => this.model!.toLowerCase().includes(h));
    } else {
      let r: Response;
      try {
        r = await fetch(`${this.base}/models`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(20_000),
        });
      } catch (e) {
        throw new BrainError(`${this.name}: нет связи (${String(e)})`);
      }
      if (r.status === 401 || r.status === 403) {
        this.cool(3600, "ключ не подходит");
        throw new BrainError(`${this.name}: ключ не подходит (${r.status}).`);
      }
      if (r.status >= 400) {
        throw new BrainError(`${this.name}: список моделей недоступен (${r.status}).`);
      }
      const data = (await r.json()) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> };
      const items = data.data ?? data.models ?? [];
      const cands: Array<[string, Record<string, unknown>]> = [];
      for (const m of items) {
        const mid = String(m.id ?? m.name ?? "").replace("models/", "");
        if (!mid || m.active === false || this.skip.some((s) => mid.toLowerCase().includes(s))) continue;
        if (this.modelFilter && !this.modelFilter(m, mid)) continue;
        cands.push([mid, m]);
      }
      if (!cands.length) throw new BrainError(`${this.name}: нет подходящей модели.`);
      let pick: string | null = null;
      for (const p of this.prefer) {
        const found = cands
          .map(([mid]) => mid)
          .filter((mid) => mid.toLowerCase().includes(p))
          .sort();
        if (found.length) {
          pick = found[found.length - 1];
          break;
        }
      }
      this.model = pick ?? cands.map(([mid]) => mid).sort()[cands.length - 1];
      const meta = Object.fromEntries(cands)[this.model] ?? {};
      const arch = (meta.architecture as { input_modalities?: string[] } | undefined) ?? {};
      const mods = arch.input_modalities ?? [];
      visionAuto =
        mods.includes("image") || this.visionHints.some((h) => this.model!.toLowerCase().includes(h));
    }
    if (["1", "true", "yes", "on"].includes(this.visionEnv)) this.vision = true;
    else if (["0", "false", "no", "off"].includes(this.visionEnv)) this.vision = false;
    else this.vision = visionAuto;
    return this.model;
  }

  private readLimits(h: Headers): void {
    const num = (k: string): number | null => {
      const v = h.get(k);
      if (v === null) return null;
      const n = Number(v);
      return Number.isFinite(n) ? Math.trunc(n) : null;
    };
    const lim: LimitsInfo = {
      requests_limit: num("x-ratelimit-limit-requests"),
      requests_left: num("x-ratelimit-remaining-requests"),
      requests_reset: parseDuration(h.get("x-ratelimit-reset-requests")),
      tokens_limit: num("x-ratelimit-limit-tokens"),
      tokens_left: num("x-ratelimit-remaining-tokens"),
      tokens_reset: parseDuration(h.get("x-ratelimit-reset-tokens")),
    };
    if (Object.values(lim).some((v) => v !== null)) {
      lim.at = Date.now() / 1000;
      this.limits = lim;
    }
  }

  async chat(messages: ChatMessage[], tools: unknown[]): Promise<ChatMessage> {
    await this.ensureModel();
    const clean = messages.map((orig) => {
      const m: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(orig)) {
        if (!k.startsWith("_")) m[k] = v;
      }
      if (orig._rc && orig._rc_by === this.name) {
        m.reasoning_content = orig._rc;
      }
      return m;
    });
    const body: Record<string, unknown> = {
      model: this.model,
      messages: clean,
      temperature: 0.3,
      max_tokens: this.maxTokens,
    };
    if (tools.length) {
      body.tools = tools;
      body.tool_choice = "auto";
    }

    let badToolRetry = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      let status = 500;
      let headers = new Headers();
      let rawText = "";
      let parsedJson: unknown = null;

      try {
        if (this.gradio) {
          const gr = await this.gradioChat(body);
          status = gr.status;
          headers = gr.headers;
          rawText = gr.text;
          parsedJson = gr.json();
        } else {
          const r = await fetch(`${this.base}/chat/completions`, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(this.timeoutMs),
          });
          status = r.status;
          headers = r.headers;
          rawText = await r.text();
        }
      } catch (e) {
        if (attempt < 1) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        throw new BrainError(`${this.name}: не ответил (${(e as Error).name || "Error"})`);
      }

      this.readLimits(headers);
      const low = rawText.toLowerCase();

      if (
        status === 413 ||
        low.includes("reduce your message size") ||
        low.includes("context_length_exceeded") ||
        low.includes("maximum context length")
      ) {
        const m = rawText.match(/Limit (\d+), Requested (\d+)/);
        throw new TooLarge(
          `${this.name}: запрос слишком большой.`,
          m ? parseInt(m[1], 10) : null,
          m ? parseInt(m[2], 10) : null
        );
      }

      if (status === 429 || (status === 503 && low.includes("quota"))) {
        const raRaw = headers.get("retry-after");
        const ra = raRaw && Number.isFinite(Number(raRaw)) ? Number(raRaw) : null;
        const daily =
          this.limits.requests_left === 0 ||
          ["per day", "rpd", "tpd", "daily", "perday", "free-models-per-day"].some((s) =>
            low.includes(s)
          );
        const reset =
          ra ??
          (daily ? this.limits.requests_reset : this.limits.tokens_reset) ??
          (daily ? 3600 : 60);
        throw new LimitError(
          `${this.name}: лимит${daily ? " на сегодня." : " на минуту."}`,
          reset,
          daily ? "provider_day" : "provider_min"
        );
      }

      if (status === 401 || status === 403) {
        this.cool(3600, "ключ не подходит");
        throw new BrainError(`${this.name}: ключ не подходит (${status}).`);
      }

      if (status === 400 || status === 422) {
        if (
          ["image", "vision", "multimodal", "content must be a string"].some((s) => low.includes(s)) &&
          hasImages(messages)
        ) {
          throw new VisionUnsupported(rawText.slice(0, 300));
        }
        if (low.includes("tool_use_failed") || low.includes("failed to call a function")) {
          if (!badToolRetry) {
            badToolRetry = true;
            continue;
          }
          return {
            role: "assistant",
            content: "Не получилось правильно вызвать инструмент. Переформулируй задачу, пожалуйста.",
          };
        }
      }

      if (status >= 400) {
        throw new BrainError(`${this.name}: ошибка ${status}`);
      }

      try {
        const data = (parsedJson ?? JSON.parse(rawText)) as {
          choices?: Array<{ message?: Record<string, unknown> }>;
        };
        const msg = data.choices?.[0]?.message;
        if (!msg) throw new Error("empty");
        const content = String(msg.content ?? "").replace(THINK_RE, "").trim();
        const out: ChatMessage = { role: "assistant", content };
        const toolCalls = msg.tool_calls as
          | Array<{ id?: string; function: { name: string; arguments?: string } }>
          | undefined;
        if (toolCalls && msg.reasoning_content) {
          out._rc = String(msg.reasoning_content).slice(0, 6000);
          out._rc_by = this.name;
        }
        if (toolCalls && toolCalls.length) {
          out.tool_calls = toolCalls.map((c, i) => ({
            id: c.id || `call_${i}_${Date.now()}`,
            type: "function",
            function: {
              name: c.function.name,
              arguments: c.function.arguments || "{}",
            },
          }));
        }
        return out;
      } catch {
        throw new BrainError(`${this.name}: пустой ответ`);
      }
    }
    throw new BrainError(`${this.name}: не ответил после нескольких попыток.`);
  }
}

function orFree(m: Record<string, unknown>, mid: string): boolean {
  const params = (m.supported_parameters as string[] | undefined) ?? [];
  return mid.endsWith(":free") && params.includes("tools");
}

export function buildProviders(): Provider[] {
  const env = (k: string, def = "") => process.env[k] ?? def;
  const found: Record<string, Provider> = {};

  const mainKey = env("LLM_API_KEY") || env("GROQ_API_KEY");
  if (mainKey) {
    const base = env("LLM_BASE_URL", "https://api.groq.com/openai/v1");
    found.groq = new Provider({
      name: base.includes("groq") ? "Groq" : "Основной",
      baseUrl: base,
      key: mainKey,
      modelEnv: env("LLM_MODEL"),
      visionEnv: env("LLM_VISION"),
      prefer: [
        "qwen/qwen3.",
        "meta-llama/llama-4-maverick",
        "meta-llama/llama-4-scout",
        "openai/gpt-oss-120b",
        "llama-3.3-70b",
        "moonshotai/kimi-k2",
        "qwen/qwen3",
      ],
      visionHints: ["qwen3.", "llama-4", "vision", "-vl", "vl-"],
      inputBudget: parseInt(env("LLM_INPUT_BUDGET", "5600"), 10) || 5600,
    });
  }
  if (env("CEREBRAS_API_KEY")) {
    found.cerebras = new Provider({
      name: "Cerebras",
      baseUrl: env("CEREBRAS_BASE_URL", "https://api.cerebras.ai/v1"),
      key: env("CEREBRAS_API_KEY"),
      modelEnv: env("CEREBRAS_MODEL"),
      visionEnv: env("CEREBRAS_VISION"),
      prefer: [
        "gpt-oss-120b",
        "qwen-3-235b",
        "qwen-3-32b",
        "llama-4-maverick",
        "llama-4-scout",
        "llama-3.3-70b",
        "zai-glm",
      ],
      visionHints: ["llama-4", "vision", "-vl"],
      inputBudget: parseInt(env("CEREBRAS_INPUT_BUDGET", "24000"), 10) || 24000,
    });
  }
  if (env("GEMINI_API_KEY")) {
    found.gemini = new Provider({
      name: "Gemini",
      baseUrl: env("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/openai"),
      key: env("GEMINI_API_KEY"),
      modelEnv: env("GEMINI_MODEL"),
      visionEnv: env("GEMINI_VISION", "1"),
      prefer: ["gemini-3.5-flash", "gemini-3-flash", "gemini-2.5-flash", "gemini-flash-latest"],
      skip: [
        "lite",
        "thinking",
        "learnlm",
        "gemma",
        "computer-use",
        "robotics",
        "deep-research",
        "nano",
        "-exp",
        "native",
      ],
      visionHints: ["gemini"],
      inputBudget: parseInt(env("GEMINI_INPUT_BUDGET", "30000"), 10) || 30000,
    });
  }
  if (env("OPENROUTER_API_KEY")) {
    found.openrouter = new Provider({
      name: "OpenRouter",
      baseUrl: env("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"),
      key: env("OPENROUTER_API_KEY"),
      modelEnv: env("OPENROUTER_MODEL"),
      visionEnv: env("OPENROUTER_VISION"),
      prefer: [
        "qwen/qwen3",
        "meta-llama/llama-4-maverick",
        "deepseek/deepseek-chat",
        "openai/gpt-oss-120b",
        "google/gemini",
        "mistralai/mistral-small",
        "meta-llama/llama-3.3-70b",
      ],
      visionHints: ["llama-4", "vision", "-vl", "gemini"],
      inputBudget: parseInt(env("OPENROUTER_INPUT_BUDGET", "16000"), 10) || 16000,
      extraHeaders: {
        "HTTP-Referer": "https://akkaiyn-ai.onrender.com",
        "X-Title": "AKKAIYN AI",
      },
      modelFilter: env("OPENROUTER_MODEL") ? null : orFree,
    });
  }
  if (env("NVIDIA_API_KEY")) {
    found.nvidia = new Provider({
      name: "NVIDIA",
      baseUrl: env("NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1"),
      key: env("NVIDIA_API_KEY"),
      modelEnv: env("NVIDIA_MODEL"),
      visionEnv: env("NVIDIA_VISION"),
      prefer: [
        "mistral-large-4",
        "kimi-k3",
        "minimax-m3",
        "nemotron-3.5-super-vl",
        "step-5",
        "glm-5",
        "meta/llama-4-maverick",
        "qwen/qwen3-235b",
        "openai/gpt-oss-120b",
        "moonshotai/kimi-k2",
        "deepseek-ai/deepseek-v3",
        "meta/llama-3.3-70b-instruct",
        "mistralai/mistral-medium",
      ],
      skip: [
        "reward",
        "safety",
        "nemoguard",
        "retriever",
        "rerank",
        "parse",
        "clip",
        "ocdr",
        "paddle",
        "deplot",
        "kosmos",
        "fuyu",
        "neva",
        "vila",
        "cosmos",
        "esm",
        "genmol",
        "molmim",
        "diffdock",
        "nv-embed",
        "bge",
        "arctic-embed",
        "coder",
        "base",
        "chatqa",
        "translate",
        "detector",
        "flux",
        "wan2",
        "parakeet",
        "riva",
        "kumo",
        "pose",
        "proteina",
        "gliner",
        "ising",
      ],
      visionHints: ["llama-4", "vision", "-vl", "mistral-large-4", "minimax-m3", "step-5", "glm-5"],
      inputBudget: parseInt(env("NVIDIA_INPUT_BUDGET", "16000"), 10) || 16000,
    });
  }
  if (env("OWN_LLM_URL")) {
    const base = env("OWN_LLM_URL")
      .replace(/\/+$/, "")
      .replace(/\/chat\/completions$/, "");
    found.own = new Provider({
      name: "Своя модель",
      baseUrl: base,
      key: env("OWN_LLM_KEY") || "none",
      modelEnv: env("OWN_LLM_MODEL", "own"),
      visionEnv: env("OWN_LLM_VISION", "0"),
      inputBudget: parseInt(env("OWN_LLM_INPUT_BUDGET", "3500"), 10) || 3500,
      timeoutMs: 900_000,
      maxTokens: parseInt(env("OWN_LLM_MAX_TOKENS", "700"), 10) || 700,
      gradio: base.includes(".hf.space") && !base.includes("/v1"),
    });
  }

  const order = env("LLM_ORDER", "groq,cerebras,gemini,nvidia,openrouter,own")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out: Provider[] = [];
  for (const k of order) {
    if (found[k]) out.push(found[k]);
  }
  for (const [k, p] of Object.entries(found)) {
    if (!order.includes(k)) out.push(p);
  }
  return out;
}

export class Brain {
  providers: Provider[];
  current: Provider | null;
  private visionKnown: boolean | null = null;

  constructor() {
    this.providers = buildProviders();
    this.current = this.providers[0] ?? null;
  }

  get model(): string | null {
    return this.current ? this.current.model : null;
  }

  get vision(): boolean {
    if (this.visionKnown !== null) return this.visionKnown;
    return (
      this.providers.some((p) => Boolean(p.model && p.vision)) ||
      this.providers.some((p) => ["1", "true", "yes", "on"].includes(p.visionEnv))
    );
  }

  set vision(value: boolean) {
    if (value === false && !this.providers.some((p) => p.vision)) {
      this.visionKnown = false;
    }
  }

  get limits(): LimitsInfo {
    return this.current ? this.current.limits : {};
  }

  inputBudget(): number {
    const p = this.pick(false);
    return p ? p.inputBudget : 5600;
  }

  status(): Array<{ n: number; ok: boolean; wait: number; vision: boolean }> {
    const now = Date.now() / 1000;
    return this.providers.map((p, i) => ({
      n: i + 1,
      ok: p.available(),
      wait: Math.max(0, Math.trunc(p.coolUntil - now)),
      vision: p.vision,
    }));
  }

  pick(needVision: boolean): Provider | null {
    return (
      this.providers.find(
        (p) => p.available() && (!needVision || p.vision || !p.model)
      ) ?? null
    );
  }

  async ensureModel(): Promise<string> {
    if (!this.providers.length) {
      throw new BrainError(
        "На сервере не задан ни один ключ ИИ (LLM_API_KEY, CEREBRAS_API_KEY, GEMINI_API_KEY или OPENROUTER_API_KEY)."
      );
    }
    for (const p of this.providers) {
      try {
        return await p.ensureModel();
      } catch (e) {
        if (e instanceof BrainError) p.cool(120, e.message);
        else throw e;
      }
    }
    throw new BrainError("Ни один провайдер ИИ сейчас недоступен.");
  }

  async chat(messages: ChatMessage[], tools: unknown[]): Promise<ChatMessage> {
    if (!this.providers.length) await this.ensureModel();
    const needVision = hasImages(messages);
    let tooLarge: TooLarge | null = null;
    const limitErrs: LimitError[] = [];
    const otherErrs: BrainError[] = [];
    const tried = new Set<Provider>();

    for (let step = 0; step < this.providers.length * 2; step++) {
      const p = this.providers.find(
        (x) => !tried.has(x) && x.available() && (!needVision || x.vision || !x.model)
      );
      if (!p) break;
      tried.add(p);
      try {
        await p.ensureModel();
        if (needVision && !p.vision) continue;
        const out = await p.chat(messages, tools);
        this.current = p;
        return out;
      } catch (e) {
        if (e instanceof LimitError) {
          p.cool(e.resetIn || 60, e.message);
          limitErrs.push(e);
        } else if (e instanceof TooLarge) {
          tooLarge = tooLarge ?? e;
        } else if (e instanceof VisionUnsupported) {
          p.vision = false;
        } else if (e instanceof BrainError) {
          if (p.available()) p.cool(60, e.message);
          otherErrs.push(e);
        } else {
          throw e;
        }
      }
    }

    if (needVision && !this.providers.some((p) => p.vision)) {
      throw new VisionUnsupported("ни один провайдер не видит картинки");
    }
    if (tooLarge) throw tooLarge;
    if (limitErrs.length || this.providers.every((p) => !p.available())) {
      const waits = this.providers.map((p) => p.coolUntil - Date.now() / 1000);
      const reset = waits.length ? Math.max(5, Math.trunc(Math.min(...waits))) : 60;
      const daily = limitErrs.length > 0 && limitErrs.every((e) => e.kind === "provider_day");
      throw new LimitError(
        `Общий лимит ИИ исчерпан${daily ? " на сегодня." : " у всех провайдеров."}`,
        reset,
        daily ? "provider_day" : "provider_min"
      );
    }
    if (otherErrs.length) {
      throw new BrainError("ИИ временно недоступен. Попробуй ещё раз через минуту.");
    }
    throw new BrainError("Не удалось получить ответ ИИ.");
  }
}
