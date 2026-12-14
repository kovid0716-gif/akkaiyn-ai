"""Хранилище AKKAIYN: Postgres (Neon) через DATABASE_URL, иначе локальный SQLite.

Все функции синхронные — вызывать через asyncio.to_thread (обёртка run()).
"""
import asyncio
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone

DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
PG = DATABASE_URL.startswith(("postgres://", "postgresql://"))
TZ = timezone(timedelta(hours=5))  # Казахстан
_lock = threading.Lock()
_sqlite = None
_pg = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id {pk}, login TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
  agent_key TEXT UNIQUE NOT NULL, daily_limit INTEGER NOT NULL DEFAULT 100, blocked INTEGER NOT NULL DEFAULT 0,
  auto_approve INTEGER NOT NULL DEFAULT 0, created_at DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, created_by INTEGER, used_by INTEGER, note TEXT, created_at DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id {pk}, user_id INTEGER NOT NULL, body TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL);
CREATE INDEX IF NOT EXISTS messages_user ON messages(user_id, id);
CREATE TABLE IF NOT EXISTS memory (id {pk}, user_id INTEGER NOT NULL, text TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS usage (user_id INTEGER NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, day));
CREATE TABLE IF NOT EXISTS chats (id {pk}, user_id INTEGER NOT NULL, title TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL);
CREATE INDEX IF NOT EXISTS chats_user ON chats(user_id, updated_at);
CREATE TABLE IF NOT EXISTS docs (user_id INTEGER NOT NULL, name TEXT NOT NULL, pages TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL, PRIMARY KEY(user_id, name));
CREATE TABLE IF NOT EXISTS msg_log (user_id INTEGER NOT NULL, ts DOUBLE PRECISION NOT NULL);
CREATE INDEX IF NOT EXISTS msg_log_user ON msg_log(user_id, ts);
CREATE TABLE IF NOT EXISTS user_win (user_id INTEGER PRIMARY KEY, start DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id INTEGER NOT NULL, body TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS chat_docs (user_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, name TEXT NOT NULL, pages TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL, PRIMARY KEY(user_id, chat_id, name));
"""


# ---------------------------------------------------------------- соединение
def _connect():
    global _sqlite
    if _sqlite is None:
        path = os.environ.get("SQLITE_PATH", os.path.join(os.path.dirname(__file__), "akkaiyn.db"))
        _sqlite = sqlite3.connect(path, check_same_thread=False)
        _sqlite.row_factory = sqlite3.Row
    return _sqlite


def _pool():
    """Пул соединений Postgres: запросы разных пользователей идут параллельно, а не по одному."""
    global _pg
    if _pg is None:
        with _lock:
            if _pg is None:
                from psycopg_pool import ConnectionPool
                _pg = ConnectionPool(
                    DATABASE_URL, min_size=1, max_size=int(os.environ.get("DB_POOL_SIZE", "10")),
                    kwargs={"autocommit": True, "connect_timeout": 20},
                    max_idle=240,      # Neon закрывает простаивающие соединения — меняем их раньше
                    max_lifetime=1800, open=True)
    return _pg


def _sql(q):
    return q if PG else q.replace("%s", "?")


def q(query, args=(), one=False, many=False):
    """Выполнить запрос. one=True — одна строка (dict|None), many=True — список dict."""
    if PG:
        import psycopg
        from psycopg.rows import dict_row
        for attempt in range(2):
            try:
                with _pool().connection() as conn, conn.cursor(row_factory=dict_row) as cur:
                    cur.execute(query, args)
                    rows = cur.fetchall() if cur.description else []
                break
            except psycopg.OperationalError:
                # соединение с Neon могло закрыться после простоя — пул заменит его, пробуем ещё раз
                if attempt:
                    raise
    else:
        with _lock:
            conn = _connect()
            cur = conn.execute(_sql(query), args)
            rows = [dict(r) for r in cur.fetchall()] if cur.description else []
            conn.commit()
    if one:
        return rows[0] if rows else None
    return rows if many else None


async def run(fn, *a, **kw):
    return await asyncio.to_thread(fn, *a, **kw)


def init():
    pk = "SERIAL PRIMARY KEY" if PG else "INTEGER PRIMARY KEY AUTOINCREMENT"
    for stmt in SCHEMA.format(pk=pk).split(";"):
        if stmt.strip():
            q(stmt)
    # миграция v2 → v2.1: у сообщений появился chat_id
    cols = [r["name"] for r in q("PRAGMA table_info(messages)", many=True)] if not PG else \
        [r["column_name"] for r in q("SELECT column_name FROM information_schema.columns WHERE table_name='messages'", many=True)]
    if "chat_id" not in cols:
        q("ALTER TABLE messages ADD COLUMN chat_id INTEGER")
    q("CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, id)")
    # вход через Google: у пользователя появился google_sub и email
    ucols = [r["name"] for r in q("PRAGMA table_info(users)", many=True)] if not PG else \
        [r["column_name"] for r in q("SELECT column_name FROM information_schema.columns WHERE table_name='users'", many=True)]
    if "google_sub" not in ucols:
        q("ALTER TABLE users ADD COLUMN google_sub TEXT")
    if "email" not in ucols:
        q("ALTER TABLE users ADD COLUMN email TEXT")
    # согласие на обучение модели: NULL — ещё не спрашивали, 0 — нет, 1 — да
    if "train_consent" not in ucols:
        q("ALTER TABLE users ADD COLUMN train_consent INTEGER")
    if "consent_at" not in ucols:
        q("ALTER TABLE users ADD COLUMN consent_at DOUBLE PRECISION")
    q("CREATE UNIQUE INDEX IF NOT EXISTS users_google ON users(google_sub)")
    # старые сообщения без чата — в чат «Первый разговор»
    for r in q("SELECT DISTINCT user_id FROM messages WHERE chat_id IS NULL", many=True):
        cid = chat_create(r["user_id"], "Первый разговор")
        q("UPDATE messages SET chat_id=%s WHERE user_id=%s AND chat_id IS NULL", (cid, r["user_id"]))


def backend():
    return "postgres" if PG else "sqlite"


# ---------------------------------------------------------------- пароли
def hash_password(pw):
    salt = secrets.token_bytes(16)
    h = hashlib.scrypt(pw.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)
    return "scrypt$" + salt.hex() + "$" + h.hex()


def check_password(pw, stored):
    try:
        _, salt, h = stored.split("$")
        calc = hashlib.scrypt(pw.encode(), salt=bytes.fromhex(salt), n=2 ** 14, r=8, p=1, dklen=32)
        return hmac.compare_digest(calc.hex(), h)
    except Exception:
        return False


def _th(token):
    return hashlib.sha256(token.encode()).hexdigest()


def today():
    return datetime.now(TZ).strftime("%Y-%m-%d")


# ---------------------------------------------------------------- пользователи
def count_owners():
    return q("SELECT COUNT(*) AS n FROM users WHERE role='owner'", one=True)["n"]


def get_user(uid):
    return q("SELECT * FROM users WHERE id=%s", (uid,), one=True)


def user_by_login(login):
    return q("SELECT * FROM users WHERE lower(login)=lower(%s)", (login,), one=True)


def user_by_agent_key(key):
    return q("SELECT * FROM users WHERE agent_key=%s", (key,), one=True)


def user_by_google(sub):
    return q("SELECT * FROM users WHERE google_sub=%s", (sub,), one=True)


def link_google(uid, sub, email):
    q("UPDATE users SET google_sub=%s, email=%s WHERE id=%s", (sub, email, uid))


def create_user(login, password, role="user", daily_limit=100):
    q("INSERT INTO users (login, pass_hash, role, agent_key, daily_limit, created_at) VALUES (%s,%s,%s,%s,%s,%s)",
      (login, hash_password(password), role, "ak_" + secrets.token_urlsafe(24), daily_limit, time.time()))
    return user_by_login(login)


def update_user(uid, **fields):
    allowed = {"daily_limit", "blocked", "auto_approve", "pass_hash", "agent_key", "train_consent", "consent_at"}
    sets = [(k, v) for k, v in fields.items() if k in allowed]
    if not sets:
        return
    q("UPDATE users SET " + ", ".join(f"{k}=%s" for k, _ in sets) + " WHERE id=%s", tuple(v for _, v in sets) + (uid,))


def rotate_agent_key(uid):
    key = "ak_" + secrets.token_urlsafe(24)
    update_user(uid, agent_key=key)
    return key


def list_users():
    rows = q("SELECT id, login, role, daily_limit, blocked, created_at FROM users ORDER BY id", many=True)
    d = today()
    used = {r["user_id"]: r["count"] for r in q("SELECT user_id, count FROM usage WHERE day=%s", (d,), many=True)}
    for r in rows:
        r["used_today"] = used.get(r["id"], 0)
    return rows


# ---------------------------------------------------------------- сессии
def new_session(uid):
    token = "s_" + secrets.token_urlsafe(32)
    q("INSERT INTO sessions (token_hash, user_id, created_at) VALUES (%s,%s,%s)", (_th(token), uid, time.time()))
    return token


def session_user(token):
    if not token:
        return None
    row = q("SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=%s", (_th(token),), one=True)
    if row and row["blocked"]:
        return None
    return row


def drop_session(token):
    q("DELETE FROM sessions WHERE token_hash=%s", (_th(token),))


def drop_user_sessions(uid):
    q("DELETE FROM sessions WHERE user_id=%s", (uid,))


# ---------------------------------------------------------------- приглашения
def create_invite(owner_id, note=""):
    code = "-".join(secrets.token_hex(2).upper() for _ in range(3))
    q("INSERT INTO invites (code, created_by, note, created_at) VALUES (%s,%s,%s,%s)", (code, owner_id, note[:60], time.time()))
    return code


def list_invites():
    return q("SELECT i.code, i.note, i.created_at, u.login AS used_by FROM invites i LEFT JOIN users u ON u.id=i.used_by ORDER BY i.created_at DESC LIMIT 50", many=True)


def take_invite(code):
    row = q("SELECT * FROM invites WHERE code=%s AND used_by IS NULL", (code.strip().upper(),), one=True)
    return row


def mark_invite(code, uid):
    q("UPDATE invites SET used_by=%s WHERE code=%s", (uid, code.strip().upper()))


def delete_invite(code):
    q("DELETE FROM invites WHERE code=%s AND used_by IS NULL", (code.strip().upper(),))


# ---------------------------------------------------------------- чаты и история
def chat_create(uid, title):
    now = time.time()
    title = (title or "Новый чат").strip()[:80] or "Новый чат"
    if PG:
        return q("INSERT INTO chats (user_id, title, created_at, updated_at) VALUES (%s,%s,%s,%s) RETURNING id",
                 (uid, title, now, now), one=True)["id"]
    q("INSERT INTO chats (user_id, title, created_at, updated_at) VALUES (%s,%s,%s,%s)", (uid, title, now, now))
    return q("SELECT id FROM chats WHERE user_id=%s ORDER BY id DESC LIMIT 1", (uid,), one=True)["id"]


def chat_list(uid, limit=200):
    return q("SELECT id, title, updated_at FROM chats WHERE user_id=%s ORDER BY updated_at DESC LIMIT %s",
             (uid, limit), many=True)


def chat_get(uid, cid):
    return q("SELECT id, title, updated_at FROM chats WHERE user_id=%s AND id=%s", (uid, cid), one=True)


def chat_rename(uid, cid, title):
    title = (title or "").strip()[:80]
    if title:
        q("UPDATE chats SET title=%s WHERE user_id=%s AND id=%s", (title, uid, cid))


def chat_delete(uid, cid):
    q("DELETE FROM messages WHERE user_id=%s AND chat_id=%s", (uid, cid))
    q("DELETE FROM chat_docs WHERE user_id=%s AND chat_id=%s", (uid, cid))
    q("DELETE FROM chats WHERE user_id=%s AND id=%s", (uid, cid))


def add_message(uid, msg, chat_id):
    now = time.time()
    q("INSERT INTO messages (user_id, chat_id, body, created_at) VALUES (%s,%s,%s,%s)",
      (uid, chat_id, json.dumps(msg, ensure_ascii=False), now))
    q("UPDATE chats SET updated_at=%s WHERE id=%s", (now, chat_id))


def chat_messages(uid, chat_id, limit=80):
    rows = q("SELECT body FROM messages WHERE user_id=%s AND chat_id=%s ORDER BY id DESC LIMIT %s",
             (uid, chat_id, limit), many=True)
    return [json.loads(r["body"]) for r in reversed(rows)]


# ---------------------------------------------------------------- память
MEMORY_MAX = 60


def memory_list(uid):
    return q("SELECT id, text, created_at FROM memory WHERE user_id=%s ORDER BY id", (uid,), many=True)


def memory_add(uid, text):
    text = " ".join(str(text).split())[:300]
    if not text:
        raise ValueError("Пустая запись.")
    if len(memory_list(uid)) >= MEMORY_MAX:
        raise ValueError(f"Память заполнена ({MEMORY_MAX} записей). Удали что-нибудь в кабинете.")
    q("INSERT INTO memory (user_id, text, created_at) VALUES (%s,%s,%s)", (uid, text, time.time()))


def memory_delete(uid, mid):
    q("DELETE FROM memory WHERE user_id=%s AND id=%s", (uid, int(mid)))


# ---------------------------------------------------------------- лимиты
def usage_today(uid):
    row = q("SELECT count FROM usage WHERE user_id=%s AND day=%s", (uid, today()), one=True)
    return row["count"] if row else 0


def usage_inc(uid):
    d = today()
    if PG:
        q("INSERT INTO usage (user_id, day, count) VALUES (%s,%s,1) ON CONFLICT (user_id, day) DO UPDATE SET count=usage.count+1", (uid, d))
    else:
        q("INSERT INTO usage (user_id, day, count) VALUES (%s,%s,1) ON CONFLICT (user_id, day) DO UPDATE SET count=count+1", (uid, d))


# ---------------------------------------------------------------- документы
def doc_save(uid, name, pages):
    q("DELETE FROM docs WHERE user_id=%s AND name=%s", (uid, name))
    q("INSERT INTO docs (user_id, name, pages, created_at) VALUES (%s,%s,%s,%s)", (uid, name, json.dumps(pages, ensure_ascii=False), time.time()))
    names = [r["name"] for r in q("SELECT name FROM docs WHERE user_id=%s ORDER BY created_at DESC", (uid,), many=True)]
    for old in names[20:]:
        q("DELETE FROM docs WHERE user_id=%s AND name=%s", (uid, old))


def doc_all(uid):
    return {r["name"]: json.loads(r["pages"]) for r in q("SELECT name, pages FROM docs WHERE user_id=%s ORDER BY created_at", (uid,), many=True)}


def doc_delete(uid, name):
    q("DELETE FROM docs WHERE user_id=%s AND name=%s", (uid, name))


# ---------------------------------------------------------------- документы чата (память только внутри чата)
def cdoc_save(uid, cid, name, pages):
    q("DELETE FROM chat_docs WHERE user_id=%s AND chat_id=%s AND name=%s", (uid, cid, name))
    q("INSERT INTO chat_docs (user_id, chat_id, name, pages, created_at) VALUES (%s,%s,%s,%s,%s)",
      (uid, cid, name, json.dumps(pages, ensure_ascii=False), time.time()))


def cdoc_all(uid, cid):
    if not cid:
        return {}
    return {r["name"]: json.loads(r["pages"]) for r in q(
        "SELECT name, pages FROM chat_docs WHERE user_id=%s AND chat_id=%s ORDER BY created_at", (uid, cid), many=True)}


# ---------------------------------------------------------------- настройки сервера и push-подписки
def kv_get(k):
    r = q("SELECT v FROM kv WHERE k=%s", (k,), one=True)
    return r["v"] if r else None


def kv_set(k, v):
    q("DELETE FROM kv WHERE k=%s", (k,))
    q("INSERT INTO kv (k, v) VALUES (%s,%s)", (k, v))


def push_add(uid, sub):
    ep = str(sub.get("endpoint", ""))[:600]
    q("DELETE FROM push_subs WHERE endpoint=%s", (ep,))
    q("INSERT INTO push_subs (endpoint, user_id, body, created_at) VALUES (%s,%s,%s,%s)",
      (ep, uid, json.dumps(sub), time.time()))
    rows = q("SELECT endpoint FROM push_subs WHERE user_id=%s ORDER BY created_at DESC", (uid,), many=True)
    for r in rows[5:]:
        q("DELETE FROM push_subs WHERE endpoint=%s", (r["endpoint"],))


def push_list(uid):
    return [json.loads(r["body"]) for r in q("SELECT body FROM push_subs WHERE user_id=%s", (uid,), many=True)]


def push_del(endpoint):
    q("DELETE FROM push_subs WHERE endpoint=%s", (str(endpoint)[:600],))


# ---------------------------------------------------------------- лимиты: окно 5 часов и неделя (с понедельника)
WINDOW = 5 * 3600


def week_start(now=None):
    d = datetime.fromtimestamp(now or time.time(), TZ)
    monday = (d - timedelta(days=d.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    return monday.timestamp()


def limits_state(uid, now=None):
    """Сколько сообщений в текущем 5-часовом окне и за неделю, и когда сброс."""
    now = now or time.time()
    w = q("SELECT start FROM user_win WHERE user_id=%s", (uid,), one=True)
    start = w["start"] if w and now - w["start"] < WINDOW else None
    h5 = q("SELECT COUNT(*) AS n FROM msg_log WHERE user_id=%s AND ts>=%s", (uid, start), one=True)["n"] if start else 0
    ws = week_start(now)
    wk = q("SELECT COUNT(*) AS n FROM msg_log WHERE user_id=%s AND ts>=%s", (uid, ws), one=True)["n"]
    return {"h5": int(h5), "h5_reset": int(start + WINDOW - now) if start else WINDOW,
            "h5_started": bool(start), "week": int(wk), "week_reset": int(ws + 7 * 86400 - now)}


def log_message(uid, now=None):
    """Учесть сообщение. Первое сообщение после сброса открывает новое 5-часовое окно."""
    now = now or time.time()
    w = q("SELECT start FROM user_win WHERE user_id=%s", (uid,), one=True)
    if not w or now - w["start"] >= WINDOW:
        q("DELETE FROM user_win WHERE user_id=%s", (uid,))
        q("INSERT INTO user_win (user_id, start) VALUES (%s,%s)", (uid, now))
    q("INSERT INTO msg_log (user_id, ts) VALUES (%s,%s)", (uid, now))
    q("DELETE FROM msg_log WHERE user_id=%s AND ts<%s", (uid, now - 15 * 86400))
