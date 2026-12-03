import dns from "node:dns/promises";
import net from "node:net";

export const MAX_SKILLS = 40;
export const MAX_MCP = 10;
export const MAX_MCP_TOOLS = 40;

export interface SkillRecord {
  id: number;
  user_id: number;
  name: string;
  description: string;
  body: string;
  enabled: number;
  plugin_id: number | null;
  created_at: number;
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerRecord {
  id: number;
  user_id: number;
  name: string;
  url: string;
  headers: Record<string, string>;
  enabled: number;
  confirm: number;
  tools: McpToolDef[];
  status: string;
  plugin_id: number | null;
  created_at: number;
}

export interface PluginRecord {
  id: number;
  user_id: number;
  name: string;
  description: string;
  version: string;
  manifest: string;
  created_at: number;
}

let nextSkillId = 1;
let nextMcpId = 1;
let nextPluginId = 1;

const skillsStore = new Map<number, SkillRecord>();
const mcpStore = new Map<number, McpServerRecord>();
const pluginsStore = new Map<number, PluginRecord>();

export function init(): void {
  // In-memory store initialized
}

const TRANS_MAP: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "j", з: "z",
  и: "i", й: "j", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "c", ч: "c", ш: "s", щ: "s",
  ъ: "_", ы: "y", ь: "_", э: "e", ю: "u", я: "a", ә: "a", ғ: "g", қ: "k",
  ң: "n", ө: "o", ұ: "u", ү: "u", һ: "h", і: "i",
};

export function slug(s: string, n = 24): string {
  const mapped = String(s)
    .toLowerCase()
    .split("")
    .map((ch) => TRANS_MAP[ch] ?? ch)
    .join("");
  const cleaned = mapped.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return (cleaned || "x").slice(0, n);
}

// ---------------------------------------------------------------- skills
export function skillsList(uid: number, onlyEnabled = false): SkillRecord[] {
  const rows = [...skillsStore.values()]
    .filter((s) => s.user_id === uid)
    .sort((a, b) => a.id - b.id);
  return onlyEnabled ? rows.filter((r) => r.enabled) : rows;
}

export function skillAdd(
  uid: number,
  name: string,
  description: string,
  body: string,
  pluginId: number | null = null
): number {
  const nm = String(name || "").trim().slice(0, 60);
  const desc = String(description || "").trim().slice(0, 300);
  const bd = String(body || "").trim().slice(0, 12000);
  if (!nm || !desc || !bd) {
    throw new Error("У навыка должны быть название, описание и инструкция.");
  }
  if (skillsList(uid).length >= MAX_SKILLS) {
    throw new Error(`Не больше ${MAX_SKILLS} навыков.`);
  }
  const id = nextSkillId++;
  skillsStore.set(id, {
    id,
    user_id: uid,
    name: nm,
    description: desc,
    body: bd,
    enabled: 1,
    plugin_id: pluginId,
    created_at: Date.now() / 1000,
  });
  return id;
}

export function skillUpdate(
  uid: number,
  sid: number,
  fields: Partial<{ name: string; description: string; body: string; enabled: boolean | number }>
): void {
  const s = skillsStore.get(sid);
  if (!s || s.user_id !== uid) return;
  if (fields.name !== undefined) s.name = String(fields.name).trim().slice(0, 60);
  if (fields.description !== undefined) s.description = String(fields.description).trim().slice(0, 300);
  if (fields.body !== undefined) s.body = String(fields.body).trim().slice(0, 12000);
  if (fields.enabled !== undefined) s.enabled = fields.enabled ? 1 : 0;
}

export function skillDelete(uid: number, sid: number): void {
  const s = skillsStore.get(sid);
  if (s && s.user_id === uid) skillsStore.delete(sid);
}

export function skillFind(uid: number, name: string): SkillRecord | null {
  const key = String(name || "").trim().toLowerCase();
  for (const s of skillsList(uid, true)) {
    if (s.name.toLowerCase() === key || slug(s.name) === slug(key)) return s;
  }
  return null;
}

// ---------------------------------------------------------------- SSRF check
function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const p = ip.split(".").map(Number);
    if (p[0] === 10) return true;
    if (p[0] === 127) return true;
    if (p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  const low = ip.toLowerCase();
  if (low === "::1" || low === "::" || low.startsWith("fe80:") || low.startsWith("fc") || low.startsWith("fd")) {
    return true;
  }
  if (low.startsWith("::ffff:")) {
    return isPrivateIp(low.slice(7));
  }
  return false;
}

export async function checkUrl(rawUrl: string): Promise<void> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("Адрес должен начинаться с https://");
  }
  if (process.env.AKKAIYN_ALLOW_LOCAL_MCP === "1" && (u.protocol === "http:" || u.protocol === "https:") && u.hostname) {
    return;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || !u.hostname) {
    throw new Error("Адрес должен начинаться с https://");
  }
  const host = u.hostname;
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error("Адреса внутренней сети и localhost запрещены.");
    return;
  }
  let addrs: Array<{ address: string }>;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`Не удалось найти сервер ${host}.`);
  }
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw new Error("Адреса внутренней сети и localhost запрещены.");
    }
  }
}

// ---------------------------------------------------------------- MCP storage
export function mcpList(uid: number, onlyEnabled = false): McpServerRecord[] {
  const rows = [...mcpStore.values()]
    .filter((m) => m.user_id === uid)
    .sort((a, b) => a.id - b.id);
  return onlyEnabled ? rows.filter((r) => r.enabled) : rows;
}

export function mcpGet(uid: number, mid: number): McpServerRecord | null {
  const m = mcpStore.get(mid);
  return m && m.user_id === uid ? m : null;
}

export async function mcpAdd(
  uid: number,
  name: string,
  url: string,
  headers: Record<string, string> = {},
  confirm = true,
  pluginId: number | null = null
): Promise<number> {
  const nm = String(name || "").trim().slice(0, 40);
  const u = String(url || "").trim().slice(0, 500);
  if (!nm) throw new Error("Укажи название сервера.");
  await checkUrl(u);
  if (mcpList(uid).length >= MAX_MCP) {
    throw new Error(`Не больше ${MAX_MCP} MCP-серверов.`);
  }
  const cleanHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k) cleanHeaders[String(k).slice(0, 80)] = String(v).slice(0, 2000);
  }
  const id = nextMcpId++;
  mcpStore.set(id, {
    id,
    user_id: uid,
    name: nm,
    url: u,
    headers: cleanHeaders,
    enabled: 1,
    confirm: confirm ? 1 : 0,
    tools: [],
    status: "",
    plugin_id: pluginId,
    created_at: Date.now() / 1000,
  });
  return id;
}

export function mcpUpdate(
  uid: number,
  mid: number,
  fields: Partial<{
    enabled: boolean | number;
    confirm: boolean | number;
    tools: McpToolDef[];
    headers: Record<string, string>;
    status: string;
    name: string;
  }>
): void {
  const m = mcpStore.get(mid);
  if (!m || m.user_id !== uid) return;
  if (fields.enabled !== undefined) m.enabled = fields.enabled ? 1 : 0;
  if (fields.confirm !== undefined) m.confirm = fields.confirm ? 1 : 0;
  if (fields.tools !== undefined) m.tools = fields.tools;
  if (fields.headers !== undefined) m.headers = fields.headers;
  if (fields.status !== undefined) m.status = String(fields.status).slice(0, 300);
  if (fields.name !== undefined) m.name = String(fields.name).slice(0, 40);
}

export function mcpDelete(uid: number, mid: number): void {
  const m = mcpStore.get(mid);
  if (m && m.user_id === uid) mcpStore.delete(mid);
}

export function publicMcp(r: McpServerRecord) {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    enabled: Boolean(r.enabled),
    confirm: Boolean(r.confirm),
    status: r.status,
    plugin_id: r.plugin_id,
    headers: Object.keys(r.headers).sort(),
    tools: r.tools.map((t) => ({
      name: t.name,
      description: (t.description || "").slice(0, 200),
    })),
  };
}

// ---------------------------------------------------------------- MCP client
export class MCPError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MCPError";
  }
}

export class MCPClient {
  static PROTOCOL = "2025-03-26";
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  session: string | null = null;
  n = 0;

  constructor(url: string, headers: Record<string, string> = {}, timeoutMs = 40_000) {
    this.url = url;
    this.headers = { ...headers };
    this.timeoutMs = timeoutMs;
  }

  private h(extra: Record<string, string> = {}): Record<string, string> {
    const out: Record<string, string> = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": MCPClient.PROTOCOL,
      ...this.headers,
      ...extra,
    };
    if (this.session) out["Mcp-Session-Id"] = this.session;
    return out;
  }

  private static parseSse(text: string, wantId: number): Record<string, unknown> | null {
    let data: string[] = [];
    for (const line of [...text.split(/\r?\n/), ""]) {
      if (line.startsWith("data:")) {
        data.push(line.slice(5).trim());
      } else if (!line.trim() && data.length) {
        try {
          const msg = JSON.parse(data.join("\n")) as Record<string, unknown>;
          if (msg && typeof msg === "object" && msg.id === wantId) return msg;
        } catch {
          // ignore invalid JSON chunks
        }
        data = [];
      }
    }
    return null;
  }

  private static extractResult(msg: Record<string, unknown> | null): Record<string, unknown> {
    if (!msg || typeof msg !== "object") throw new MCPError("Сервер прислал непонятный ответ.");
    if (msg.error) {
      const e = msg.error as { message?: string; code?: unknown };
      throw new MCPError(`${e.message ?? "ошибка"} (${e.code ?? ""})`);
    }
    return (msg.result as Record<string, unknown>) ?? {};
  }

  private async rpc(method: string, params?: Record<string, unknown>, notify = false): Promise<Record<string, unknown> | null> {
    const body: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) body.params = params;
    let id = 0;
    if (!notify) {
      this.n += 1;
      id = this.n;
      body.id = id;
    }
    const r = await fetch(this.url, {
      method: "POST",
      headers: this.h(),
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (r.status === 401 || r.status === 403) {
      throw new MCPError(`Сервер отказал в доступе (${r.status}). Проверь токен в заголовках.`);
    }
    if (r.status >= 400) {
      const txt = await r.text();
      throw new MCPError(`Ошибка сервера ${r.status}: ${txt.slice(0, 200)}`);
    }
    const sid = r.headers.get("mcp-session-id");
    if (sid) this.session = sid;
    if (notify) return null;
    const ctype = r.headers.get("content-type") ?? "";
    const txt = await r.text();
    const msg = ctype.includes("text/event-stream")
      ? MCPClient.parseSse(txt, id)
      : txt
        ? (JSON.parse(txt) as Record<string, unknown>)
        : null;
    return MCPClient.extractResult(msg);
  }

  async start(): Promise<void> {
    await checkUrl(this.url);
    await this.rpc("initialize", {
      protocolVersion: MCPClient.PROTOCOL,
      capabilities: {},
      clientInfo: { name: "AKKAIYN", version: "2.2" },
    });
    await this.rpc("notifications/initialized", undefined, true);
  }

  async tools(): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const res = (await this.rpc("tools/list", cursor ? { cursor } : {})) ?? {};
      const list = (res.tools as Array<Record<string, unknown>>) ?? [];
      out.push(...list);
      cursor = res.nextCursor as string | undefined;
      if (!cursor) break;
    }
    return out;
  }

  async call(name: string, args: Record<string, unknown>): Promise<string> {
    const res = (await this.rpc("tools/call", { name, arguments: args || {} })) ?? {};
    const parts: string[] = [];
    const content = (res.content as Array<Record<string, unknown>>) ?? [];
    for (const c of content) {
      if (c.type === "text") parts.push(String(c.text ?? ""));
      else if (c.type === "resource") {
        const rr = (c.resource as Record<string, unknown>) ?? {};
        parts.push(String(rr.text ?? `[ресурс ${rr.uri ?? ""}]`));
      } else if (c.type === "image") parts.push("[картинка]");
      else parts.push(JSON.stringify(c).slice(0, 2000));
    }
    if (res.structuredContent && !parts.length) {
      parts.push(JSON.stringify(res.structuredContent));
    }
    const text = parts.join("\n").trim() || "(пустой ответ)";
    return (res.isError ? "Ошибка: " : "") + text.slice(0, 15000);
  }
}

export async function mcpDiscover(url: string, headers: Record<string, string>): Promise<McpToolDef[]> {
  const c = new MCPClient(url, headers, 30_000);
  await c.start();
  const tools = await c.tools();
  return tools
    .filter((t) => Boolean(t.name))
    .map((t) => ({
      name: String(t.name),
      description: String(t.description ?? "").slice(0, 1000),
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
    }));
}

export async function mcpCall(
  url: string,
  headers: Record<string, string>,
  name: string,
  args: Record<string, unknown>
): Promise<string> {
  const c = new MCPClient(url, headers, 90_000);
  await c.start();
  return await c.call(name, args);
}

// ---------------------------------------------------------------- AI tool builders
function normalizeSchema(s: unknown): Record<string, unknown> {
  const obj = s && typeof s === "object" ? { ...(s as Record<string, unknown>) } : {};
  delete obj.$schema;
  if (!obj.type) obj.type = "object";
  if (!obj.properties) obj.properties = {};
  return obj;
}

export function toolName(server: string, tool: string): string {
  return `mcp_${slug(server, 16)}__${slug(tool, 40)}`.slice(0, 64);
}

export function buildTools(uid: number): {
  tools: Array<Record<string, unknown>>;
  route: Record<string, [McpServerRecord, string]>;
  skills: SkillRecord[];
} {
  const tools: Array<Record<string, unknown>> = [];
  const route: Record<string, [McpServerRecord, string]> = {};
  for (const srv of mcpList(uid, true)) {
    for (const t of srv.tools) {
      if (tools.length >= MAX_MCP_TOOLS) break;
      const n = toolName(srv.name, t.name);
      if (route[n]) continue;
      route[n] = [srv, t.name];
      tools.push({
        type: "function",
        function: {
          name: n,
          description: `[MCP ${srv.name}] ${(t.description || t.name).slice(0, 900)}`,
          parameters: normalizeSchema(t.inputSchema),
        },
      });
    }
  }
  const skills = skillsList(uid, true);
  return { tools, route, skills };
}

export const SKILL_TOOL = {
  type: "function",
  function: {
    name: "use_skill",
    description: "Загрузить полную инструкцию навыка по названию. Вызывай, когда задача подходит под описание навыка.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
};

// ---------------------------------------------------------------- plugins
export function pluginsList(uid: number) {
  return [...pluginsStore.values()]
    .filter((p) => p.user_id === uid)
    .sort((a, b) => a.id - b.id)
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      version: p.version,
      created_at: p.created_at,
      skills: [...skillsStore.values()].filter((s) => s.plugin_id === p.id).length,
      mcp: [...mcpStore.values()].filter((m) => m.plugin_id === p.id).length,
    }));
}

export function validateManifest(m: unknown) {
  if (!m || typeof m !== "object" || Array.isArray(m)) {
    throw new Error("Манифест плагина должен быть JSON-объектом.");
  }
  const obj = m as Record<string, unknown>;
  const name = String(obj.name ?? "").trim().slice(0, 60);
  if (!name) throw new Error("В манифесте нет поля name.");
  const skills = (obj.skills as unknown[]) ?? [];
  let mcpsRaw = obj.mcp ?? obj.mcpServers ?? [];
  if (mcpsRaw && typeof mcpsRaw === "object" && !Array.isArray(mcpsRaw)) {
    mcpsRaw = Object.entries(mcpsRaw as Record<string, unknown>).map(([k, v]) => ({
      name: k,
      ...(v && typeof v === "object" ? (v as Record<string, unknown>) : {}),
    }));
  }
  if (!Array.isArray(skills) || !Array.isArray(mcpsRaw)) {
    throw new Error("skills и mcp должны быть списками.");
  }
  if (!skills.length && !mcpsRaw.length) {
    throw new Error("В плагине нет ни навыков, ни MCP-серверов.");
  }
  for (const s of skills) {
    const sk = s as Record<string, unknown>;
    if (!sk || typeof sk !== "object" || !sk.name || !sk.description || !(sk.body || sk.instructions)) {
      throw new Error("У каждого навыка нужны name, description и body.");
    }
  }
  for (const s of mcpsRaw) {
    const mc = s as Record<string, unknown>;
    if (!mc || typeof mc !== "object" || !mc.name || !mc.url) {
      throw new Error("У каждого MCP-сервера нужны name и url.");
    }
  }
  return {
    name,
    skills: skills as Array<{ name: string; description: string; body?: string; instructions?: string }>,
    mcps: mcpsRaw as Array<{ name: string; url: string; headers?: Record<string, string>; confirm?: boolean }>,
    description: String(obj.description ?? "").slice(0, 300),
    version: String(obj.version ?? "").slice(0, 20),
  };
}

export async function pluginInstall(uid: number, manifest: unknown): Promise<{ pid: number; added: number[] }> {
  const { name, skills, mcps, description, version } = validateManifest(manifest);
  if (pluginsList(uid).some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`Плагин «${name}» уже установлен.`);
  }
  for (const s of mcps) {
    await checkUrl(String(s.url));
  }
  const pid = nextPluginId++;
  pluginsStore.set(pid, {
    id: pid,
    user_id: uid,
    name,
    description,
    version,
    manifest: JSON.stringify(manifest).slice(0, 60000),
    created_at: Date.now() / 1000,
  });
  try {
    for (const s of skills) {
      skillAdd(uid, s.name, s.description, s.body || s.instructions || "", pid);
    }
    const added: number[] = [];
    for (const s of mcps) {
      added.push(await mcpAdd(uid, s.name, s.url, s.headers ?? {}, s.confirm ?? true, pid));
    }
    return { pid, added };
  } catch (e) {
    pluginDelete(uid, pid);
    throw e;
  }
}

export function pluginDelete(uid: number, pid: number): void {
  for (const [id, s] of skillsStore.entries()) {
    if (s.user_id === uid && s.plugin_id === pid) skillsStore.delete(id);
  }
  for (const [id, m] of mcpStore.entries()) {
    if (m.user_id === uid && m.plugin_id === pid) mcpStore.delete(id);
  }
  const p = pluginsStore.get(pid);
  if (p && p.user_id === uid) pluginsStore.delete(pid);
}

const CATALOG = [
  {
    id: "study",
    name: "Учёба",
    version: "1.0",
    description: "Конспекты, тесты для самопроверки и объяснение тем простыми словами.",
    skills: [
      {
        name: "Конспект",
        description: "Сделать конспект документа, статьи или темы.",
        body: "1. Если есть документ — прочитай его (read_document) целиком по частям.\n2. Структура: заголовок; «Коротко» — 3–5 предложений; «Главное» — пункты с ключевыми понятиями **жирным**; «Определения»; «Что запомнить» — 5 пунктов.\n3. Пиши своими словами, без воды. Указывай страницы документа, откуда взято.",
      },
      {
        name: "Тест",
        description: "Составить тест для самопроверки по теме или документу и проверить ответы.",
        body: "1. Составь 5–10 вопросов с вариантами A–D, по возрастанию сложности. Правильные ответы НЕ показывай сразу.\n2. Попроси пользователя ответить списком (например: 1A 2C ...).\n3. Проверь: счёт, разбор каждой ошибки в 1–2 предложения, что повторить.",
      },
      {
        name: "Объясни просто",
        description: "Объяснить сложную тему просто, с примерами.",
        body: "Объясняй в 3 слоя: 1) одно предложение сути; 2) аналогия из жизни; 3) подробнее с примером. В конце — 2 вопроса для проверки понимания.",
      },
    ],
  },
  {
    id: "writer",
    name: "Тексты и письма",
    version: "1.0",
    description: "Деловые письма, посты и редактура текста.",
    skills: [
      {
        name: "Деловое письмо",
        description: "Написать деловое письмо или официальное обращение.",
        body: "Уточни (если не ясно): кому, цель, срок. Структура: тема письма; обращение; 1 абзац — суть; 1–2 абзаца — детали; чёткая просьба/следующий шаг; подпись. Вежливо, без канцелярита. Дай 2 варианта: строгий и дружелюбный.",
      },
      {
        name: "Редактор",
        description: "Отредактировать текст: грамматика, стиль, сокращение.",
        body: "Исправь ошибки, убери повторы и воду, сохрани смысл и голос автора. Выведи итоговый текст, затем коротко — список главных правок.",
      },
      {
        name: "Пост для соцсетей",
        description: "Написать пост для Instagram, Telegram или VK.",
        body: "Первая строка — цепляющая. 3–6 коротких абзацев, эмодзи умеренно, в конце — призыв к действию и 3–6 хэштегов. Дай 2 варианта разной длины.",
      },
    ],
  },
  {
    id: "dev",
    name: "Разработчик",
    version: "1.0",
    description: "Код-ревью, поиск ошибок и объяснение кода.",
    skills: [
      {
        name: "Код-ревью",
        description: "Проверить код: ошибки, безопасность, читаемость.",
        body: "Разбери код по пунктам: 1) ошибки и баги (с номерами строк); 2) безопасность; 3) производительность; 4) читаемость. Для каждого — конкретное исправление кодом. В конце — итог: что исправить в первую очередь.",
      },
      {
        name: "Отладка",
        description: "Найти причину ошибки по тексту ошибки или описанию.",
        body: "1. Объясни, что означает ошибка. 2. Перечисли вероятные причины по убыванию. 3. Для главной — шаги проверки и исправленный код. Если есть доступ к ПК — можно прочитать файл (read_file) и выполнить команду (run_command) для проверки.",
      },
    ],
  },
];

export function catalog() {
  return CATALOG.map((c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    version: c.version,
    skills: c.skills.map((s) => s.name),
    mcp: [] as string[],
  }));
}

export function catalogManifest(cid: string) {
  const c = CATALOG.find((x) => x.id === cid);
  if (!c) return null;
  const { id: _id, ...rest } = c;
  return rest;
}
