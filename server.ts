import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { WebSocketServer, type WebSocket } from "ws";
import { type AgentContext, runChatTurn, type StepPayload } from "./src/agent.ts";
import * as db from "./src/db.ts";
import * as documents from "./src/documents.ts";
import * as ext from "./src/extensions.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, "dist");
const VERSION = "2.2.0";
const COOKIE_NAME = "akkaiyn_sid";
const MAX_UPLOAD = 15 * 1024 * 1024;
const USER_DAILY_LIMIT = Number(process.env.USER_DAILY_LIMIT || 100);

db.init();
ext.init();

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface UserRuntime {
  panels: Set<WebSocket>;
  agent: WebSocket | null;
  agentInfo: Record<string, unknown>;
  confirms: Map<string, (ok: boolean) => void>;
  agentCalls: Map<string, (res: { ok?: boolean; result?: string; image?: string }) => void>;
  busy: boolean;
  stopFlag: boolean;
}

const runtimes = new Map<number, UserRuntime>();

function getRuntime(uid: number): UserRuntime {
  let rt = runtimes.get(uid);
  if (!rt) {
    rt = {
      panels: new Set(),
      agent: null,
      agentInfo: {},
      confirms: new Map(),
      agentCalls: new Map(),
      busy: false,
      stopFlag: false,
    };
    runtimes.set(uid, rt);
  }
  return rt;
}

function sendWs(ws: WebSocket, ev: Record<string, unknown>): void {
  if (ws.readyState === 1) ws.send(JSON.stringify(ev));
}

function broadcastUser(uid: number, ev: Record<string, unknown>): void {
  const rt = getRuntime(uid);
  const raw = JSON.stringify(ev);
  for (const ws of [...rt.panels]) {
    if (ws.readyState === 1) ws.send(raw);
    else rt.panels.delete(ws);
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function authUser(req: Request): db.User {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[COOKIE_NAME] || "";
  const u = db.sessionUser(token);
  if (!u) throw new HttpError(401, "Требуется авторизация.");
  return u;
}

function ownerUser(req: Request): db.User {
  const u = authUser(req);
  if (u.role !== "owner") throw new HttpError(403, "Доступ только для владельца.");
  return u;
}

function setSessionCookie(res: Response, sid: string): void {
  res.cookie(COOKIE_NAME, sid, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 30 * 24 * 3600 * 1000,
  });
}

function publicUser(u: db.User) {
  return {
    id: u.id,
    login: u.login,
    role: u.role,
    agent_key: u.agent_key,
    daily_limit: u.daily_limit,
    auto_approve: Boolean(u.auto_approve),
    used_today: db.usageToday(u.id),
  };
}

// ---------------------------------------------------------------- Express
const app = express();
app.use(express.json({ limit: "6mb" }));

const uploadMw = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD },
});

app.all("/health", (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") return res.status(405).end();
  return res.json({
    ok: true,
    app: "AKKAIYN AI",
    version: VERSION,
    db: db.backend(),
    gemini_configured: Boolean(process.env.GEMINI_API_KEY),
  });
});

app.get("/manifest.webmanifest", (_req, res) => {
  res.type("application/manifest+json").json({
    name: "AKKAIYN AI",
    short_name: "AKKAIYN",
    start_url: "/",
    display: "standalone",
    background_color: "#08090d",
    theme_color: "#08090d",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  });
});

// ---- Auth ----
app.get("/api/auth/status", (_req, res) => {
  res.json({ need_setup: db.countOwners() === 0 });
});

app.post("/api/auth/setup", (req, res) => {
  if (db.countOwners() > 0) throw new HttpError(400, "Владелец уже создан.");
  const body = (req.body ?? {}) as { login?: string; password?: string };
  const login = String(body.login ?? "").trim();
  const password = String(body.password ?? "");
  if (login.length < 2 || login.length > 32) throw new HttpError(400, "Логин от 2 до 32 символов.");
  if (password.length < 4) throw new HttpError(400, "Пароль не короче 4 символов.");
  const u = db.createUser(login, password, "owner", 0);
  db.chatCreate(u.id, "Новый чат");
  const sid = db.newSession(u.id);
  setSessionCookie(res, sid);
  res.json({ ok: true, user: publicUser(u) });
});

app.post("/api/auth/login", (req, res) => {
  const body = (req.body ?? {}) as { login?: string; password?: string };
  const login = String(body.login ?? "").trim();
  const password = String(body.password ?? "");
  const u = db.userByLogin(login);
  if (!u || !db.checkPassword(password, u.pass_hash)) {
    throw new HttpError(401, "Неверный логин или пароль.");
  }
  if (u.blocked) throw new HttpError(403, "Аккаунт заблокирован.");
  const sid = db.newSession(u.id);
  setSessionCookie(res, sid);
  res.json({ ok: true, user: publicUser(u) });
});

app.post("/api/auth/register", (req, res) => {
  if (db.countOwners() === 0) throw new HttpError(400, "Сначала создайте владельца.");
  const body = (req.body ?? {}) as { login?: string; password?: string; invite?: string };
  const login = String(body.login ?? "").trim();
  const password = String(body.password ?? "");
  const invite = String(body.invite ?? "").trim();
  if (login.length < 2 || login.length > 32) throw new HttpError(400, "Логин от 2 до 32 символов.");
  if (password.length < 4) throw new HttpError(400, "Пароль не короче 4 символов.");
  if (db.userByLogin(login)) throw new HttpError(400, "Такой логин уже занят.");
  const inv = db.takeInvite(invite);
  if (!inv) throw new HttpError(400, "Код приглашения не найден или уже использован.");
  const u = db.createUser(login, password, "user", USER_DAILY_LIMIT);
  db.markInvite(inv.code, u.id);
  db.chatCreate(u.id, "Новый чат");
  const sid = db.newSession(u.id);
  setSessionCookie(res, sid);
  res.json({ ok: true, user: publicUser(u) });
});

app.post("/api/auth/logout", (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[COOKIE_NAME]) db.dropSession(cookies[COOKIE_NAME]);
  res.clearCookie(COOKIE_NAME, { path: "/" });
  res.json({ ok: true });
});

// ---- Profile & Workspace ----
app.get("/api/me", (req, res) => {
  const u = authUser(req);
  const rt = getRuntime(u.id);
  let chats = db.chatList(u.id);
  if (!chats.length) {
    db.chatCreate(u.id, "Новый чат");
    chats = db.chatList(u.id);
  }
  res.json({
    user: publicUser(u),
    chats,
    docs: Object.keys(db.docAll(u.id)),
    memory: db.memoryList(u.id),
    skills: ext.skillsList(u.id),
    mcp: ext.mcpList(u.id).map(ext.publicMcp),
    plugins: ext.pluginsList(u.id),
    catalog: ext.catalog(),
    agent_online: Boolean(rt.agent),
    agent_info: rt.agentInfo,
  });
});

app.post("/api/me/password", (req, res) => {
  const u = authUser(req);
  const body = (req.body ?? {}) as { password?: string };
  const pw = String(body.password ?? "");
  if (pw.length < 4) throw new HttpError(400, "Пароль не короче 4 символов.");
  db.updateUser(u.id, { pass_hash: db.hashPassword(pw) });
  res.json({ ok: true });
});

app.post("/api/me/agent-key", (req, res) => {
  const u = authUser(req);
  const key = db.rotateAgentKey(u.id);
  res.json({ ok: true, agent_key: key });
});

app.post("/api/me/auto-approve", (req, res) => {
  const u = authUser(req);
  const body = (req.body ?? {}) as { value?: boolean };
  db.updateUser(u.id, { auto_approve: body.value ? 1 : 0 });
  res.json({ ok: true, auto_approve: Boolean(body.value) });
});

// ---- Chats ----
app.get("/api/chats", (req, res) => {
  const u = authUser(req);
  res.json(db.chatList(u.id));
});

app.post("/api/chats", (req, res) => {
  const u = authUser(req);
  const body = (req.body ?? {}) as { title?: string };
  const id = db.chatCreate(u.id, body.title || "Новый чат");
  res.json(db.chatGet(u.id, id));
});

app.get("/api/chats/:cid", (req, res) => {
  const u = authUser(req);
  const cid = Number(req.params.cid);
  const chat = db.chatGet(u.id, cid);
  if (!chat) throw new HttpError(404, "Чат не найден.");
  res.json({ chat, messages: db.chatMessages(u.id, cid) });
});

app.patch("/api/chats/:cid", (req, res) => {
  const u = authUser(req);
  const cid = Number(req.params.cid);
  const body = (req.body ?? {}) as { title?: string };
  db.chatRename(u.id, cid, body.title || "");
  res.json(db.chatGet(u.id, cid));
});

app.delete("/api/chats/:cid", (req, res) => {
  const u = authUser(req);
  const cid = Number(req.params.cid);
  db.chatDelete(u.id, cid);
  res.json({ ok: true });
});

// ---- Documents ----
app.post("/api/upload", uploadMw.single("file"), async (req, res, next) => {
  try {
    const u = authUser(req);
    const file = req.file;
    if (!file) throw new HttpError(400, "Файл не выбран.");
    const name = path.basename(file.originalname || "document.txt");
    const pages = await documents.extract(name, file.buffer);
    db.docSave(u.id, name, pages);
    res.json({ ok: true, name, pages: pages.length, docs: Object.keys(db.docAll(u.id)) });
  } catch (e) {
    next(new HttpError(400, (e as Error).message));
  }
});

app.delete("/api/docs/:name", (req, res) => {
  const u = authUser(req);
  db.docDelete(u.id, req.params.name);
  res.json({ ok: true, docs: Object.keys(db.docAll(u.id)) });
});

// ---- Memory ----
app.get("/api/memory", (req, res) => {
  const u = authUser(req);
  res.json(db.memoryList(u.id));
});

app.post("/api/memory", (req, res) => {
  const u = authUser(req);
  const body = (req.body ?? {}) as { text?: string };
  try {
    db.memoryAdd(u.id, body.text || "");
    res.json(db.memoryList(u.id));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});

app.delete("/api/memory/:mid", (req, res) => {
  const u = authUser(req);
  db.memoryDelete(u.id, Number(req.params.mid));
  res.json(db.memoryList(u.id));
});

// ---- Skills & Plugins ----
app.post("/api/skills", (req, res) => {
  const u = authUser(req);
  const b = (req.body ?? {}) as { name?: string; description?: string; body?: string };
  try {
    ext.skillAdd(u.id, b.name || "", b.description || "", b.body || "");
    res.json(ext.skillsList(u.id));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});

app.patch("/api/skills/:sid", (req, res) => {
  const u = authUser(req);
  const b = (req.body ?? {}) as { enabled?: boolean };
  ext.skillUpdate(u.id, Number(req.params.sid), { enabled: b.enabled });
  res.json(ext.skillsList(u.id));
});

app.delete("/api/skills/:sid", (req, res) => {
  const u = authUser(req);
  ext.skillDelete(u.id, Number(req.params.sid));
  res.json(ext.skillsList(u.id));
});

app.post("/api/catalog/:cid/install", async (req, res, next) => {
  try {
    const u = authUser(req);
    const man = ext.catalogManifest(req.params.cid);
    if (!man) throw new HttpError(404, "Плагин не найден.");
    await ext.pluginInstall(u.id, man);
    res.json({ ok: true, plugins: ext.pluginsList(u.id), skills: ext.skillsList(u.id) });
  } catch (e) {
    next(new HttpError(400, (e as Error).message));
  }
});

app.delete("/api/plugins/:pid", (req, res) => {
  const u = authUser(req);
  ext.pluginDelete(u.id, Number(req.params.pid));
  res.json({ ok: true, plugins: ext.pluginsList(u.id), skills: ext.skillsList(u.id), mcp: ext.mcpList(u.id).map(ext.publicMcp) });
});

// ---- MCP ----
app.post("/api/mcp", async (req, res, next) => {
  try {
    const u = authUser(req);
    const b = (req.body ?? {}) as { name?: string; url?: string; headers?: Record<string, string>; confirm?: boolean };
    const id = await ext.mcpAdd(u.id, b.name || "", b.url || "", b.headers || {}, b.confirm ?? true);
    try {
      const tools = await ext.mcpDiscover(b.url || "", b.headers || {});
      ext.mcpUpdate(u.id, id, { tools, status: `OK (${tools.length} инстр.)` });
    } catch (e) {
      ext.mcpUpdate(u.id, id, { status: (e as Error).message });
    }
    res.json(ext.mcpList(u.id).map(ext.publicMcp));
  } catch (e) {
    next(new HttpError(400, (e as Error).message));
  }
});

app.post("/api/mcp/:mid/refresh", async (req, res, next) => {
  try {
    const u = authUser(req);
    const srv = ext.mcpGet(u.id, Number(req.params.mid));
    if (!srv) throw new HttpError(404, "MCP не найден.");
    try {
      const tools = await ext.mcpDiscover(srv.url, srv.headers);
      ext.mcpUpdate(u.id, srv.id, { tools, status: `OK (${tools.length} инстр.)` });
    } catch (e) {
      ext.mcpUpdate(u.id, srv.id, { status: (e as Error).message });
    }
    res.json(ext.mcpList(u.id).map(ext.publicMcp));
  } catch (e) {
    next(e);
  }
});

app.patch("/api/mcp/:mid", (req, res) => {
  const u = authUser(req);
  const b = (req.body ?? {}) as { enabled?: boolean; confirm?: boolean };
  ext.mcpUpdate(u.id, Number(req.params.mid), b);
  res.json(ext.mcpList(u.id).map(ext.publicMcp));
});

app.delete("/api/mcp/:mid", (req, res) => {
  const u = authUser(req);
  ext.mcpDelete(u.id, Number(req.params.mid));
  res.json(ext.mcpList(u.id).map(ext.publicMcp));
});

// ---- Owner ----
app.get("/api/owner/users", (req, res) => {
  ownerUser(req);
  res.json({ users: db.listUsers(), invites: db.listInvites() });
});

app.patch("/api/owner/users/:uid", (req, res) => {
  const owner = ownerUser(req);
  const targetId = Number(req.params.uid);
  if (targetId === owner.id) throw new HttpError(400, "Нельзя менять самого себя.");
  const b = (req.body ?? {}) as { daily_limit?: number; blocked?: boolean };
  const fields: Partial<Pick<db.User, "daily_limit" | "blocked">> = {};
  if (b.daily_limit !== undefined) fields.daily_limit = Math.max(0, Math.trunc(Number(b.daily_limit)));
  if (b.blocked !== undefined) {
    fields.blocked = b.blocked ? 1 : 0;
    if (b.blocked) db.dropUserSessions(targetId);
  }
  db.updateUser(targetId, fields);
  res.json({ users: db.listUsers() });
});

app.post("/api/owner/invites", (req, res) => {
  const owner = ownerUser(req);
  const b = (req.body ?? {}) as { note?: string };
  const code = db.createInvite(owner.id, b.note || "");
  res.json({ code, invites: db.listInvites() });
});

app.delete("/api/owner/invites/:code", (req, res) => {
  ownerUser(req);
  db.deleteInvite(req.params.code);
  res.json({ invites: db.listInvites() });
});

// ---------------------------------------------------------------- WebSockets
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  if (pathname !== "/ws/panel" && pathname !== "/ws/agent") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (pathname === "/ws/panel") {
      const cookies = parseCookies(req.headers.cookie);
      const user = db.sessionUser(cookies[COOKIE_NAME] || "");
      if (!user) {
        ws.close(4401, "Unauthorized");
        return;
      }
      handlePanelWs(ws, user);
    } else {
      handleAgentWs(ws);
    }
  });
});

function handlePanelWs(ws: WebSocket, initialUser: db.User): void {
  const uid = initialUser.id;
  const rt = getRuntime(uid);
  rt.panels.add(ws);
  sendWs(ws, { type: "agent_status", online: Boolean(rt.agent), info: rt.agentInfo });

  ws.on("message", async (raw) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      return;
    }

    const u = db.getUser(uid);
    if (!u || u.blocked) {
      ws.close(4401);
      return;
    }

    if (msg.type === "chat") {
      const cid = Number(msg.chat_id);
      const text = String(msg.text ?? "").trim();
      const images = Array.isArray(msg.images)
        ? msg.images.filter((x): x is string => typeof x === "string").slice(0, 4)
        : [];
      if (!text && !images.length) return;
      if (rt.busy) {
        sendWs(ws, { type: "error", text: "Дождитесь завершения предыдущего ответа." });
        return;
      }
      if (u.daily_limit > 0 && db.usageToday(u.id) >= u.daily_limit) {
        sendWs(ws, { type: "error", text: `Достигнут дневной лимит (${u.daily_limit} запросов).` });
        return;
      }
      const chat = db.chatGet(u.id, cid);
      if (!chat) {
        sendWs(ws, { type: "error", text: "Чат не найден." });
        return;
      }

      const prevMsgs = db.chatMessages(u.id, cid).map((m) => ({
        role: String(m.role ?? "user"),
        text: String(m.text ?? ""),
      }));

      const userEntry = {
        id: crypto.randomUUID(),
        role: "user",
        text: text || "Проанализируй изображение",
        images: images.length ? images : undefined,
      };
      db.addMessage(u.id, userEntry, cid);
      if (prevMsgs.length === 0 && text) {
        db.chatRename(u.id, cid, text.slice(0, 42) + (text.length > 42 ? "…" : ""));
      }
      db.usageInc(u.id);

      rt.busy = true;
      rt.stopFlag = false;
      broadcastUser(uid, { type: "busy", value: true, used_today: db.usageToday(u.id) });

      const stepLogs: StepPayload[] = [];
      const ctx: AgentContext = {
        user: u,
        docs: db.docAll(u.id),
        agentOnline: Boolean(rt.agent),
        agentInfo: rt.agentInfo,
        emit: (ev) => {
          if (ev.type === "step" && ev.step) {
            const st = ev.step as StepPayload;
            const idx = stepLogs.findIndex((x) => x.id === st.id);
            if (idx >= 0) stepLogs[idx] = st;
            else stepLogs.push(st);
          }
          broadcastUser(uid, ev);
        },
        requestConfirm: (action, description) => {
          const id = crypto.randomBytes(6).toString("hex");
          broadcastUser(uid, { type: "confirm_request", payload: { id, action, description } });
          return new Promise((resolve) => {
            const t = setTimeout(() => {
              rt.confirms.delete(id);
              resolve(false);
            }, 120_000);
            rt.confirms.set(id, (ok) => {
              clearTimeout(t);
              rt.confirms.delete(id);
              resolve(ok);
            });
          });
        },
        callPcAgent: (tool, args) => {
          if (!rt.agent) return Promise.resolve({ ok: false, result: "ПК-агент не подключён." });
          const id = crypto.randomBytes(8).toString("hex");
          return new Promise((resolve) => {
            const t = setTimeout(() => {
              rt.agentCalls.delete(id);
              resolve({ ok: false, result: "Таймаут ПК-агента." });
            }, 60_000);
            rt.agentCalls.set(id, (res) => {
              clearTimeout(t);
              rt.agentCalls.delete(id);
              resolve(res);
            });
            sendWs(rt.agent!, { type: "call", id, tool, args });
          });
        },
        isStopped: () => rt.stopFlag,
      };

      try {
        const answer = await runChatTurn(prevMsgs, userEntry.text, images, ctx);
        const assistantEntry = {
          id: crypto.randomUUID(),
          role: "assistant",
          text: answer,
          steps: stepLogs,
        };
        db.addMessage(u.id, assistantEntry, cid);
        broadcastUser(uid, { type: "assistant_msg", chat_id: cid, message: assistantEntry });
      } catch (e) {
        const errEntry = {
          id: crypto.randomUUID(),
          role: "assistant",
          text: `Ошибка: ${(e as Error).message}`,
          steps: stepLogs,
        };
        db.addMessage(u.id, errEntry, cid);
        broadcastUser(uid, { type: "assistant_msg", chat_id: cid, message: errEntry });
      } finally {
        rt.busy = false;
        broadcastUser(uid, { type: "busy", value: false });
      }
    } else if (msg.type === "stop") {
      rt.stopFlag = true;
      for (const r of rt.confirms.values()) r(false);
    } else if (msg.type === "confirm_reply") {
      const r = rt.confirms.get(String(msg.id ?? ""));
      if (r) r(Boolean(msg.approved));
    }
  });

  ws.on("close", () => {
    rt.panels.delete(ws);
  });
}

function handleAgentWs(ws: WebSocket): void {
  let uid: number | null = null;
  ws.on("message", (raw) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      return;
    }
    if (uid === null && msg.type === "auth") {
      const u = db.userByAgentKey(String(msg.token ?? ""));
      if (!u || u.blocked) {
        sendWs(ws, { type: "auth_err", error: "Неверный ключ агента" });
        ws.close(4401);
        return;
      }
      uid = u.id;
      const rt = getRuntime(uid);
      rt.agent = ws;
      rt.agentInfo = { host: msg.host, os: msg.os, screen: msg.screen };
      sendWs(ws, { type: "auth_ok", user: u.login, version: VERSION });
      broadcastUser(uid, { type: "agent_status", online: true, info: rt.agentInfo });
      return;
    }
    if (uid === null) return;
    const rt = getRuntime(uid);
    if (msg.type === "result") {
      const r = rt.agentCalls.get(String(msg.id ?? ""));
      if (r) r(msg as { ok?: boolean; result?: string; image?: string });
    } else if (msg.type === "ping") {
      sendWs(ws, { type: "pong", t: Date.now() / 1000 });
    }
  });

  ws.on("close", () => {
    if (uid !== null) {
      const rt = getRuntime(uid);
      if (rt.agent === ws) {
        rt.agent = null;
        rt.agentInfo = {};
        broadcastUser(uid, { type: "agent_status", online: false, info: {} });
      }
    }
  });
}

// Global JSON error handler
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) return res.status(err.status).json({ detail: err.message });
  if ((err as { code?: string })?.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ detail: "Файл больше 15 МБ" });
  }
  const msg = err instanceof Error ? err.message : "Внутренняя ошибка сервера";
  return res.status(500).json({ detail: msg });
});

async function start() {
  if (process.env.NODE_ENV !== "production" || !fs.existsSync(DIST_DIR)) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(DIST_DIR));
    app.get("/{*path}", (_req, res) => {
      res.sendFile(path.join(DIST_DIR, "index.html"));
    });
  }

  const PORT = Number(process.env.PORT || 3000);
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`AKKAIYN AI server listening on http://0.0.0.0:${PORT}`);
  });
}

void start();
