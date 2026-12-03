import crypto from "node:crypto";

export const TZ_OFFSET_MS = 5 * 3600 * 1000; // Kazakhstan (UTC+5)
export const MEMORY_MAX = 60;

export interface User {
  id: number;
  login: string;
  pass_hash: string;
  role: "owner" | "user";
  agent_key: string;
  daily_limit: number;
  blocked: number;
  auto_approve: number;
  created_at: number;
}

export interface ChatRecord {
  id: number;
  user_id: number;
  title: string;
  created_at: number;
  updated_at: number;
}

export interface MessageRecord {
  id: number;
  user_id: number;
  chat_id: number;
  body: string;
  created_at: number;
}

export interface MemoryItem {
  id: number;
  user_id: number;
  text: string;
  created_at: number;
}

export interface InviteItem {
  code: string;
  created_by: number;
  used_by: number | null;
  note: string;
  created_at: number;
}

let nextUserId = 1;
let nextChatId = 1;
let nextMessageId = 1;
let nextMemoryId = 1;

const users = new Map<number, User>();
const sessions = new Map<string, { user_id: number; created_at: number }>();
const invites = new Map<string, InviteItem>();
const chats = new Map<number, ChatRecord>();
const messages: MessageRecord[] = [];
const memories = new Map<number, MemoryItem>();
const usage = new Map<string, number>();
const docs = new Map<number, Map<string, string[]>>();

export function init(): void {
  // In-memory store ready immediately
}

export function backend(): string {
  return "memory";
}

export function nowSec(): number {
  return Date.now() / 1000;
}

export function today(): string {
  const d = new Date(Date.now() + TZ_OFFSET_MS);
  return d.toISOString().slice(0, 10);
}

export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32, { N: 2 ** 14, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${h.toString("hex")}`;
}

export function checkPassword(pw: string, stored: string): boolean {
  try {
    const parts = stored.split("$");
    if (parts.length !== 3) return false;
    const [, saltHex, hHex] = parts;
    const calc = crypto.scryptSync(pw, Buffer.from(saltHex, "hex"), 32, { N: 2 ** 14, r: 8, p: 1 });
    const expected = Buffer.from(hHex, "hex");
    if (calc.length !== expected.length) return false;
    return crypto.timingSafeEqual(calc, expected);
  } catch {
    return false;
  }
}

function tokenHash(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// ---------------------------------------------------------------- users
export function countOwners(): number {
  let n = 0;
  for (const u of users.values()) {
    if (u.role === "owner") n++;
  }
  return n;
}

export function getUser(uid: number): User | null {
  return users.get(uid) ?? null;
}

export function userByLogin(login: string): User | null {
  const low = login.toLowerCase();
  for (const u of users.values()) {
    if (u.login.toLowerCase() === low) return u;
  }
  return null;
}

export function userByAgentKey(key: string): User | null {
  for (const u of users.values()) {
    if (u.agent_key === key) return u;
  }
  return null;
}

export function createUser(
  login: string,
  password: string,
  role: "owner" | "user" = "user",
  dailyLimit = 100
): User {
  const user: User = {
    id: nextUserId++,
    login,
    pass_hash: hashPassword(password),
    role,
    agent_key: "ak_" + crypto.randomBytes(24).toString("base64url"),
    daily_limit: dailyLimit,
    blocked: 0,
    auto_approve: 0,
    created_at: nowSec(),
  };
  users.set(user.id, user);
  return user;
}

export function updateUser(
  uid: number,
  fields: Partial<Pick<User, "daily_limit" | "blocked" | "auto_approve" | "pass_hash" | "agent_key">>
): void {
  const u = users.get(uid);
  if (!u) return;
  if (fields.daily_limit !== undefined) u.daily_limit = fields.daily_limit;
  if (fields.blocked !== undefined) u.blocked = fields.blocked;
  if (fields.auto_approve !== undefined) u.auto_approve = fields.auto_approve;
  if (fields.pass_hash !== undefined) u.pass_hash = fields.pass_hash;
  if (fields.agent_key !== undefined) u.agent_key = fields.agent_key;
}

export function rotateAgentKey(uid: number): string {
  const key = "ak_" + crypto.randomBytes(24).toString("base64url");
  updateUser(uid, { agent_key: key });
  return key;
}

export function listUsers(): Array<{
  id: number;
  login: string;
  role: string;
  daily_limit: number;
  blocked: number;
  created_at: number;
  used_today: number;
}> {
  const d = today();
  return [...users.values()]
    .sort((a, b) => a.id - b.id)
    .map((u) => ({
      id: u.id,
      login: u.login,
      role: u.role,
      daily_limit: u.daily_limit,
      blocked: u.blocked,
      created_at: u.created_at,
      used_today: usage.get(`${u.id}:${d}`) ?? 0,
    }));
}

// ---------------------------------------------------------------- sessions
export function newSession(uid: number): string {
  const token = "s_" + crypto.randomBytes(32).toString("base64url");
  sessions.set(tokenHash(token), { user_id: uid, created_at: nowSec() });
  return token;
}

export function sessionUser(token: string): User | null {
  if (!token) return null;
  const s = sessions.get(tokenHash(token));
  if (!s) return null;
  const u = users.get(s.user_id);
  if (!u || u.blocked) return null;
  return u;
}

export function dropSession(token: string): void {
  sessions.delete(tokenHash(token));
}

export function dropUserSessions(uid: number): void {
  for (const [k, v] of sessions.entries()) {
    if (v.user_id === uid) sessions.delete(k);
  }
}

// ---------------------------------------------------------------- invites
export function createInvite(ownerId: number, note = ""): string {
  const part = () => crypto.randomBytes(2).toString("hex").toUpperCase();
  const code = `${part()}-${part()}-${part()}`;
  invites.set(code, {
    code,
    created_by: ownerId,
    used_by: null,
    note: note.slice(0, 60),
    created_at: nowSec(),
  });
  return code;
}

export function listInvites(): Array<{
  code: string;
  note: string;
  created_at: number;
  used_by: string | null;
}> {
  return [...invites.values()]
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 50)
    .map((i) => ({
      code: i.code,
      note: i.note,
      created_at: i.created_at,
      used_by: i.used_by !== null ? users.get(i.used_by)?.login ?? null : null,
    }));
}

export function takeInvite(code: string): InviteItem | null {
  const item = invites.get(code.trim().toUpperCase());
  if (!item || item.used_by !== null) return null;
  return item;
}

export function markInvite(code: string, uid: number): void {
  const item = invites.get(code.trim().toUpperCase());
  if (item) item.used_by = uid;
}

export function deleteInvite(code: string): void {
  const k = code.trim().toUpperCase();
  const item = invites.get(k);
  if (item && item.used_by === null) invites.delete(k);
}

// ---------------------------------------------------------------- chats & messages
export function chatCreate(uid: number, title: string): number {
  const now = nowSec();
  const cleanTitle = (title || "Новый чат").trim().slice(0, 80) || "Новый чат";
  const id = nextChatId++;
  chats.set(id, { id, user_id: uid, title: cleanTitle, created_at: now, updated_at: now });
  return id;
}

export function chatList(uid: number, limit = 200): Array<{ id: number; title: string; updated_at: number }> {
  return [...chats.values()]
    .filter((c) => c.user_id === uid)
    .sort((a, b) => b.updated_at - a.updated_at)
    .slice(0, limit)
    .map((c) => ({ id: c.id, title: c.title, updated_at: c.updated_at }));
}

export function chatGet(uid: number, cid: number): { id: number; title: string; updated_at: number } | null {
  const c = chats.get(cid);
  if (!c || c.user_id !== uid) return null;
  return { id: c.id, title: c.title, updated_at: c.updated_at };
}

export function chatRename(uid: number, cid: number, title: string): void {
  const clean = (title || "").trim().slice(0, 80);
  const c = chats.get(cid);
  if (clean && c && c.user_id === uid) c.title = clean;
}

export function chatDelete(uid: number, cid: number): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].user_id === uid && messages[i].chat_id === cid) {
      messages.splice(i, 1);
    }
  }
  const c = chats.get(cid);
  if (c && c.user_id === uid) chats.delete(cid);
}

export function addMessage(uid: number, msg: unknown, chatId: number): void {
  const now = nowSec();
  messages.push({
    id: nextMessageId++,
    user_id: uid,
    chat_id: chatId,
    body: JSON.stringify(msg),
    created_at: now,
  });
  const c = chats.get(chatId);
  if (c) c.updated_at = now;
}

export function chatMessages(uid: number, chatId: number, limit = 80): Array<Record<string, unknown>> {
  const filtered = messages.filter((m) => m.user_id === uid && m.chat_id === chatId);
  return filtered.slice(-limit).map((m) => JSON.parse(m.body) as Record<string, unknown>);
}

// ---------------------------------------------------------------- memory
export function memoryList(uid: number): Array<{ id: number; text: string; created_at: number }> {
  return [...memories.values()]
    .filter((m) => m.user_id === uid)
    .sort((a, b) => a.id - b.id)
    .map((m) => ({ id: m.id, text: m.text, created_at: m.created_at }));
}

export function memoryAdd(uid: number, text: string): void {
  const clean = String(text ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .slice(0, 300);
  if (!clean) throw new Error("Пустая запись.");
  if (memoryList(uid).length >= MEMORY_MAX) {
    throw new Error(`Память заполнена (${MEMORY_MAX} записей). Удали что-нибудь в кабинете.`);
  }
  const id = nextMemoryId++;
  memories.set(id, { id, user_id: uid, text: clean, created_at: nowSec() });
}

export function memoryDelete(uid: number, mid: number): void {
  const item = memories.get(Number(mid));
  if (item && item.user_id === uid) memories.delete(item.id);
}

// ---------------------------------------------------------------- usage limits
export function usageToday(uid: number): number {
  return usage.get(`${uid}:${today()}`) ?? 0;
}

export function usageInc(uid: number): void {
  const k = `${uid}:${today()}`;
  usage.set(k, (usage.get(k) ?? 0) + 1);
}

// ---------------------------------------------------------------- documents
export function docSave(uid: number, name: string, pages: string[]): void {
  let userDocs = docs.get(uid);
  if (!userDocs) {
    userDocs = new Map<string, string[]>();
    docs.set(uid, userDocs);
  }
  if (userDocs.has(name)) userDocs.delete(name);
  userDocs.set(name, pages);
  while (userDocs.size > 20) {
    const oldest = userDocs.keys().next().value;
    if (oldest !== undefined) userDocs.delete(oldest);
    else break;
  }
}

export function docAll(uid: number): Record<string, string[]> {
  const userDocs = docs.get(uid);
  if (!userDocs) return {};
  return Object.fromEntries(userDocs.entries());
}

export function docDelete(uid: number, name: string): void {
  docs.get(uid)?.delete(name);
}
