import crypto from "node:crypto";
import { type Content, type FunctionDeclaration, GoogleGenAI, Type } from "@google/genai";
import { Brain, BrainError, type ChatMessage } from "./brain.ts";
import * as db from "./db.ts";
import * as documents from "./documents.ts";
import * as ext from "./extensions.ts";

export interface StepPayload {
  id: string;
  tool: string;
  detail: string;
  status: "running" | "done" | "error";
}

export interface AgentContext {
  user: db.User;
  docs: Record<string, string[]>;
  agentOnline: boolean;
  agentInfo: Record<string, unknown>;
  emit: (event: Record<string, unknown>) => void;
  requestConfirm: (action: string, description: string) => Promise<boolean>;
  callPcAgent: (tool: string, args: Record<string, unknown>) => Promise<{ ok?: boolean; result?: string; image?: string }>;
  isStopped: () => boolean;
}

const PC_NEEDS_CONFIRM = new Set([
  "pc_click",
  "pc_type",
  "pc_hotkey",
  "pc_open",
  "pc_run_command",
]);

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function webSearch(query: string): Promise<string> {
  const u = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=ru-ru`;
  const r = await fetch(u, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    signal: AbortSignal.timeout(15_000),
  });
  const html = await r.text();
  const out: string[] = [];
  const blockRe =
    /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null && out.length < 6) {
    let href = m[1];
    const uddg = href.match(/uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1]);
    const title = stripHtml(m[2]).replace(/\s+/g, " ").trim();
    const snippet = stripHtml(m[3] || "").replace(/\s+/g, " ").trim();
    if (title) out.push(`${title}\n${href}\n${snippet}`);
  }
  return out.length ? out.join("\n\n") : "По запросу ничего не найдено.";
}

async function fetchPage(rawUrl: string): Promise<string> {
  const url = /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`;
  await ext.checkUrl(url);
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; AKKAIYN-AI/2.2)" },
    redirect: "follow",
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status >= 400) return `Ошибка HTTP ${res.status} при открытии ${url}`;
  const raw = await res.text();
  return stripHtml(raw).slice(0, 12_000) || "(пустая страница)";
}

const BASE_GEMINI_TOOLS: FunctionDeclaration[] = [
  {
    name: "web_search",
    description: "Поиск актуальной информации в интернете.",
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING, description: "Поисковый запрос" } },
      required: ["query"],
    },
  },
  {
    name: "fetch_page",
    description: "Прочитать текст веб-страницы по URL.",
    parameters: {
      type: Type.OBJECT,
      properties: { url: { type: Type.STRING, description: "URL страницы" } },
      required: ["url"],
    },
  },
  {
    name: "list_documents",
    description: "Показать список загруженных пользователем документов.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "read_document",
    description: "Прочитать страницы загруженного документа.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING, description: "Имя документа" },
        start_page: { type: Type.INTEGER, description: "Начальная страница (1-based)" },
        count: { type: Type.INTEGER, description: "Количество страниц (до 10)" },
      },
      required: ["name"],
    },
  },
  {
    name: "search_documents",
    description: "Поиск по тексту загруженных документов.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: "Ключевые слова" },
        name: { type: Type.STRING, description: "Необязательно: имя файла" },
      },
      required: ["query"],
    },
  },
  {
    name: "save_memory",
    description: "Запомнить важный факт о пользователе или его предпочтениях в постоянную память.",
    parameters: {
      type: Type.OBJECT,
      properties: { text: { type: Type.STRING, description: "Короткий факт для запоминания" } },
      required: ["text"],
    },
  },
  {
    name: "use_skill",
    description: "Загрузить полную инструкцию навыка по названию.",
    parameters: {
      type: Type.OBJECT,
      properties: { name: { type: Type.STRING, description: "Название навыка" } },
      required: ["name"],
    },
  },
];

const PC_GEMINI_TOOLS: FunctionDeclaration[] = [
  {
    name: "pc_screenshot",
    description: "Сделать скриншот экрана подключённого ПК.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "pc_open",
    description: "Открыть программу, файл или ссылку на ПК.",
    parameters: {
      type: Type.OBJECT,
      properties: { target: { type: Type.STRING, description: "Имя программы, путь или URL" } },
      required: ["target"],
    },
  },
  {
    name: "pc_click",
    description: "Кликнуть мышкой на экране ПК по координатам x, y.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        x: { type: Type.INTEGER },
        y: { type: Type.INTEGER },
        button: { type: Type.STRING },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "pc_type",
    description: "Ввести текст на подключённом ПК.",
    parameters: {
      type: Type.OBJECT,
      properties: { text: { type: Type.STRING } },
      required: ["text"],
    },
  },
  {
    name: "pc_hotkey",
    description: "Нажать комбинацию клавиш на ПК (например: ctrl,c).",
    parameters: {
      type: Type.OBJECT,
      properties: { keys: { type: Type.STRING } },
      required: ["keys"],
    },
  },
  {
    name: "pc_read_file",
    description: "Прочитать текстовый файл на компьютере пользователя.",
    parameters: {
      type: Type.OBJECT,
      properties: { path: { type: Type.STRING } },
      required: ["path"],
    },
  },
  {
    name: "pc_run_command",
    description: "Выполнить команду в терминале на компьютере пользователя.",
    parameters: {
      type: Type.OBJECT,
      properties: { command: { type: Type.STRING } },
      required: ["command"],
    },
  },
];

function convertSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object") return { type: "object", properties: {} };
  const s = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof s.type === "string") out.type = s.type.toLowerCase();
  if (s.description) out.description = s.description;
  if (s.required) out.required = s.required;
  if (s.properties && typeof s.properties === "object") {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s.properties as Record<string, unknown>)) {
      props[k] = convertSchema(v);
    }
    out.properties = props;
  }
  if (s.items) out.items = convertSchema(s.items);
  return out;
}

function toGeminiType(t: string): Type {
  switch (t.toLowerCase()) {
    case "string":
      return Type.STRING;
    case "number":
      return Type.NUMBER;
    case "integer":
      return Type.INTEGER;
    case "boolean":
      return Type.BOOLEAN;
    case "array":
      return Type.ARRAY;
    default:
      return Type.OBJECT;
  }
}

function mcpSchemaToGemini(schema: unknown): FunctionDeclaration["parameters"] {
  if (!schema || typeof schema !== "object") return { type: Type.OBJECT, properties: {} };
  const s = schema as Record<string, unknown>;
  const props: Record<string, unknown> = {};
  if (s.properties && typeof s.properties === "object") {
    for (const [k, v] of Object.entries(s.properties as Record<string, unknown>)) {
      const propObj = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
      props[k] = {
        type: toGeminiType(String(propObj.type ?? "string")),
        description: propObj.description ? String(propObj.description) : undefined,
      };
    }
  }
  return {
    type: Type.OBJECT,
    properties: props as NonNullable<FunctionDeclaration["parameters"]>["properties"],
    required: Array.isArray(s.required) ? s.required.map(String) : undefined,
  };
}

function buildSystemInstruction(ctx: AgentContext, skills: ext.SkillRecord[]): string {
  const mem = db.memoryList(ctx.user.id);
  const memText = mem.length ? mem.map((m) => `- ${m.text}`).join("\n") : "пока пусто";
  const docList = documents.listing(ctx.docs);
  const skillText = skills.length
    ? skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
    : "нет";
  const host = ctx.agentInfo.host ? String(ctx.agentInfo.host) : "";

  return (
    "Ты — AKKAIYN AI, умный персональный и рабочий ИИ-ассистент.\n" +
    `Пользователь: ${ctx.user.login} (${ctx.user.role}).\n` +
    `ПК-агент: ${ctx.agentOnline ? `подключён (${host})` : "не подключён"}.\n` +
    `Память о пользователе:\n${memText}\n\n` +
    `Загруженные документы:\n${docList}\n\n` +
    `Доступные навыки (загружай через use_skill):\n${skillText}\n\n` +
    "Отвечай на языке пользователя, понятно, по делу и с поддержкой Markdown. Используй инструменты, когда нужно найти информацию, прочитать документ, запомнить факт или выполнить действие."
  );
}

async function runTool(
  ctx: AgentContext,
  name: string,
  args: Record<string, unknown>,
  mcpRoute: Record<string, [ext.McpServerRecord, string]>
): Promise<string> {
  if (name in mcpRoute) {
    const [srv, origName] = mcpRoute[name];
    if (srv.confirm && !ctx.user.auto_approve) {
      const ok = await ctx.requestConfirm(
        `${srv.name}: ${origName}`,
        JSON.stringify(args, null, 2)
      );
      if (!ok) return "Пользователь отклонил вызов MCP-инструмента.";
    }
    return await ext.mcpCall(srv.url, srv.headers, origName, args);
  }

  if (PC_NEEDS_CONFIRM.has(name) && !ctx.user.auto_approve) {
    const ok = await ctx.requestConfirm(name, JSON.stringify(args, null, 2));
    if (!ok) return "Пользователь отклонил действие на ПК.";
  }

  switch (name) {
    case "web_search":
      return await webSearch(String(args.query ?? ""));
    case "fetch_page":
      return await fetchPage(String(args.url ?? ""));
    case "list_documents":
      return documents.listing(ctx.docs);
    case "read_document":
      return documents.read(
        ctx.docs,
        String(args.name ?? ""),
        Number(args.start_page ?? 1),
        Number(args.count ?? 5)
      );
    case "search_documents":
      return documents.search(
        ctx.docs,
        String(args.query ?? ""),
        args.name ? String(args.name) : undefined
      );
    case "save_memory": {
      db.memoryAdd(ctx.user.id, String(args.text ?? ""));
      ctx.emit({ type: "memory_updated" });
      return "Факт сохранён в память.";
    }
    case "use_skill": {
      const sk = ext.skillFind(ctx.user.id, String(args.name ?? ""));
      return sk ? `Инструкция навыка «${sk.name}»:\n${sk.body}` : "Навык не найден.";
    }
    case "pc_screenshot": {
      const r = await ctx.callPcAgent("screenshot", {});
      return r.ok ? "Скриншот получен." : `Ошибка: ${r.result}`;
    }
    case "pc_open": {
      const r = await ctx.callPcAgent("open", { target: args.target });
      return r.ok ? String(r.result ?? "Открыто") : `Ошибка: ${r.result}`;
    }
    case "pc_click": {
      const r = await ctx.callPcAgent("click", args);
      return r.ok ? String(r.result ?? "Клик выполнен") : `Ошибка: ${r.result}`;
    }
    case "pc_type": {
      const r = await ctx.callPcAgent("type", args);
      return r.ok ? String(r.result ?? "Текст введён") : `Ошибка: ${r.result}`;
    }
    case "pc_hotkey": {
      const r = await ctx.callPcAgent("hotkey", args);
      return r.ok ? String(r.result ?? "Нажато") : `Ошибка: ${r.result}`;
    }
    case "pc_read_file": {
      const r = await ctx.callPcAgent("read_file", args);
      return r.ok ? String(r.result ?? "") : `Ошибка: ${r.result}`;
    }
    case "pc_run_command": {
      const r = await ctx.callPcAgent("run_command", args);
      return r.ok ? String(r.result ?? "") : `Ошибка: ${r.result}`;
    }
    default:
      return `Неизвестный инструмент: ${name}`;
  }
}

const fallbackBrain = new Brain();

export async function runChatTurn(
  history: Array<{ role: string; text: string }>,
  userText: string,
  images: string[],
  ctx: AgentContext
): Promise<string> {
  const { tools: mcpOpenAiTools, route: mcpRoute, skills } = ext.buildTools(ctx.user.id);
  const maxSteps = Math.max(4, Math.min(20, Number(process.env.AKKAIYN_MAX_STEPS || 15)));
  const sysPrompt = buildSystemInstruction(ctx, skills);

  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    const ai = new GoogleGenAI({
      apiKey: geminiKey,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });

    const decls: FunctionDeclaration[] = [
      ...BASE_GEMINI_TOOLS,
      ...(ctx.agentOnline ? PC_GEMINI_TOOLS : []),
      ...Object.entries(mcpRoute).map(([fnName, [srv, origName]]) => {
        const meta = srv.tools.find((t) => t.name === origName);
        return {
          name: fnName,
          description: `[MCP ${srv.name}] ${(meta?.description || origName).slice(0, 800)}`,
          parameters: mcpSchemaToGemini(meta?.inputSchema),
        };
      }),
    ];

    const contents: Content[] = history.slice(-16).map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.text }],
    }));
    const userParts: Content["parts"] = [{ text: userText }];
    for (const img of images) {
      userParts.push({ inlineData: { mimeType: "image/jpeg", data: img } });
    }
    contents.push({ role: "user", parts: userParts });

    for (let step = 0; step < maxSteps; step++) {
      if (ctx.isStopped()) return "Остановлено пользователем.";
      const resp = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents,
        config: {
          systemInstruction: sysPrompt,
          tools: [{ functionDeclarations: decls }],
        },
      });
      const calls = resp.functionCalls;
      if (!calls || !calls.length) {
        return resp.text?.trim() || "Готово.";
      }
      if (resp.candidates?.[0]?.content) contents.push(resp.candidates[0].content);

      const responseParts: NonNullable<Content["parts"]> = [];
      for (const call of calls) {
        const sid = crypto.randomBytes(4).toString("hex");
        const args = (call.args ?? {}) as Record<string, unknown>;
        const st: StepPayload = {
          id: sid,
          tool: call.name ?? "tool",
          detail: JSON.stringify(args).slice(0, 80),
          status: "running",
        };
        ctx.emit({ type: "step", step: st });
        let out = "";
        try {
          out = await runTool(ctx, call.name ?? "", args, mcpRoute);
          st.status = out.startsWith("Ошибка") || out.startsWith("Пользователь отклонил") ? "error" : "done";
        } catch (e) {
          out = `Ошибка: ${(e as Error).message}`;
          st.status = "error";
        }
        st.detail = out.slice(0, 120);
        ctx.emit({ type: "step", step: st });
        responseParts.push({
          functionResponse: {
            id: call.id,
            name: call.name ?? "tool",
            response: { result: out },
          },
        });
      }
      contents.push({ role: "user", parts: responseParts });
    }
    return "Достигнут лимит шагов.";
  }

  if (fallbackBrain.providers.length > 0) {
    const baseOpenAi = [...BASE_GEMINI_TOOLS, ...(ctx.agentOnline ? PC_GEMINI_TOOLS : [])].map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: convertSchema(t.parameters),
      },
    }));
    const allTools = [...baseOpenAi, ...mcpOpenAiTools];

    const msgs: ChatMessage[] = [
      { role: "system", content: sysPrompt },
      ...history.slice(-16).map((m) => ({ role: m.role, content: m.text })),
      images.length
        ? {
            role: "user",
            content: [
              { type: "text", text: userText },
              ...images.map((b) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b}` } })),
            ],
          }
        : { role: "user", content: userText },
    ];

    for (let step = 0; step < maxSteps; step++) {
      if (ctx.isStopped()) return "Остановлено пользователем.";
      const reply = await fallbackBrain.chat(msgs, allTools);
      msgs.push(reply);
      const calls = reply.tool_calls ?? [];
      if (!calls.length) {
        return typeof reply.content === "string" && reply.content ? reply.content : "Готово.";
      }
      for (const tc of calls) {
        const sid = crypto.randomBytes(4).toString("hex");
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          args = {};
        }
        const st: StepPayload = {
          id: sid,
          tool: tc.function.name,
          detail: JSON.stringify(args).slice(0, 80),
          status: "running",
        };
        ctx.emit({ type: "step", step: st });
        let out = "";
        try {
          out = await runTool(ctx, tc.function.name, args, mcpRoute);
          st.status = out.startsWith("Ошибка") || out.startsWith("Пользователь отклонил") ? "error" : "done";
        } catch (e) {
          out = `Ошибка: ${(e as Error).message}`;
          st.status = "error";
        }
        st.detail = out.slice(0, 120);
        ctx.emit({ type: "step", step: st });
        msgs.push({ role: "tool", tool_call_id: tc.id, content: out.slice(0, 6000) });
      }
    }
    return "Достигнут лимит шагов.";
  }

  throw new BrainError(
    "API-ключ модели не настроен. Укажите GEMINI_API_KEY (или LLM_API_KEY) в настройках Secrets проекта."
  );
}
