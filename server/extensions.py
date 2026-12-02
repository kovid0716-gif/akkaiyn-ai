"""Расширения AKKAIYN: навыки (skills), MCP-серверы и плагины (наборы навыков и MCP).

Навык — инструкция, которую ИИ подгружает инструментом use_skill, когда задача подходит под описание.
MCP-сервер — удалённый сервер Model Context Protocol (Streamable HTTP или SSE); его инструменты
становятся инструментами ИИ с именами mcp_<сервер>__<инструмент>.
Плагин — JSON-манифест {name, description, version, skills:[...], mcp:[...]}; устанавливается целиком.
"""
import asyncio
import ipaddress
import json
import re
import socket
import time
from urllib.parse import urlparse

import httpx

import db

SCHEMA = """
CREATE TABLE IF NOT EXISTS skills (id {pk}, user_id INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  body TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, plugin_id INTEGER, created_at DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_servers (id {pk}, user_id INTEGER NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL,
  headers TEXT NOT NULL DEFAULT '{{}}', enabled INTEGER NOT NULL DEFAULT 1, confirm INTEGER NOT NULL DEFAULT 1,
  tools TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT '', plugin_id INTEGER, created_at DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS plugins (id {pk}, user_id INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '', manifest TEXT NOT NULL, created_at DOUBLE PRECISION NOT NULL)
"""

MAX_SKILLS = 40
MAX_MCP = 10
MAX_MCP_TOOLS = 40
NAME_RE = re.compile(r"[^a-z0-9_]+")


def init():
    pk = "SERIAL PRIMARY KEY" if db.PG else "INTEGER PRIMARY KEY AUTOINCREMENT"
    for stmt in SCHEMA.format(pk=pk).split(";"):
        if stmt.strip():
            db.q(stmt)


def _insert(table, row):
    cols = list(row)
    sql = f"INSERT INTO {table} ({','.join(cols)}) VALUES ({','.join(['%s'] * len(cols))})"
    if db.PG:
        return db.q(sql + " RETURNING id", tuple(row.values()), one=True)["id"]
    db.q(sql, tuple(row.values()))
    return db.q(f"SELECT id FROM {table} WHERE user_id=%s ORDER BY id DESC LIMIT 1", (row["user_id"],), one=True)["id"]


def slug(s, n=24):
    s = NAME_RE.sub("_", str(s).lower().translate(str.maketrans(
        "абвгдеёжзийклмнопрстуфхцчшщъыьэюяәғқңөұүһі",
        "abvgdeejzijklmnoprstufhccss_y_euaagknouuhi"))).strip("_")
    return (s or "x")[:n]


# ---------------------------------------------------------------- навыки
def skills_list(uid, only_enabled=False):
    rows = db.q("SELECT id, name, description, body, enabled, plugin_id FROM skills WHERE user_id=%s ORDER BY id",
                (uid,), many=True)
    return [r for r in rows if r["enabled"]] if only_enabled else rows


def skill_add(uid, name, description, body, plugin_id=None):
    name, description, body = str(name).strip()[:60], str(description).strip()[:300], str(body).strip()[:12000]
    if not name or not description or not body:
        raise ValueError("У навыка должны быть название, описание и инструкция.")
    if len(skills_list(uid)) >= MAX_SKILLS:
        raise ValueError(f"Не больше {MAX_SKILLS} навыков.")
    return _insert("skills", {"user_id": uid, "name": name, "description": description, "body": body,
                              "enabled": 1, "plugin_id": plugin_id, "created_at": time.time()})


def skill_update(uid, sid, **f):
    allowed = {k: v for k, v in f.items() if k in ("name", "description", "body", "enabled")}
    for k, v in allowed.items():
        if k == "enabled":
            v = 1 if v else 0
        db.q(f"UPDATE skills SET {k}=%s WHERE user_id=%s AND id=%s", (v, uid, sid))


def skill_delete(uid, sid):
    db.q("DELETE FROM skills WHERE user_id=%s AND id=%s", (uid, sid))


def skill_find(uid, name):
    key = str(name).strip().lower()
    for s in skills_list(uid, True):
        if s["name"].lower() == key or slug(s["name"]) == slug(key):
            return s
    return None


# ---------------------------------------------------------------- MCP: хранение
def mcp_list(uid, only_enabled=False):
    rows = db.q("SELECT id, name, url, headers, enabled, confirm, tools, status, plugin_id FROM mcp_servers "
                "WHERE user_id=%s ORDER BY id", (uid,), many=True)
    for r in rows:
        r["headers"] = json.loads(r["headers"] or "{}")
        r["tools"] = json.loads(r["tools"] or "[]")
    return [r for r in rows if r["enabled"]] if only_enabled else rows


def mcp_get(uid, mid):
    return next((r for r in mcp_list(uid) if r["id"] == mid), None)


def mcp_add(uid, name, url, headers=None, confirm=True, plugin_id=None):
    name, url = str(name).strip()[:40], str(url).strip()[:500]
    if not name:
        raise ValueError("Укажи название сервера.")
    check_url(url)
    if len(mcp_list(uid)) >= MAX_MCP:
        raise ValueError(f"Не больше {MAX_MCP} MCP-серверов.")
    headers = {str(k)[:80]: str(v)[:2000] for k, v in (headers or {}).items() if k}
    return _insert("mcp_servers", {"user_id": uid, "name": name, "url": url, "headers": json.dumps(headers),
                                   "enabled": 1, "confirm": 1 if confirm else 0, "tools": "[]", "status": "",
                                   "plugin_id": plugin_id, "created_at": time.time()})


def mcp_update(uid, mid, **f):
    for k, v in f.items():
        if k in ("enabled", "confirm"):
            db.q(f"UPDATE mcp_servers SET {k}=%s WHERE user_id=%s AND id=%s", (1 if v else 0, uid, mid))
        elif k in ("tools", "headers"):
            db.q(f"UPDATE mcp_servers SET {k}=%s WHERE user_id=%s AND id=%s", (json.dumps(v, ensure_ascii=False), uid, mid))
        elif k in ("status", "name"):
            db.q(f"UPDATE mcp_servers SET {k}=%s WHERE user_id=%s AND id=%s", (str(v)[:300], uid, mid))


def mcp_delete(uid, mid):
    db.q("DELETE FROM mcp_servers WHERE user_id=%s AND id=%s", (uid, mid))


def public_mcp(r):
    return {"id": r["id"], "name": r["name"], "url": r["url"], "enabled": bool(r["enabled"]),
            "confirm": bool(r["confirm"]), "status": r["status"], "plugin_id": r["plugin_id"],
            "headers": sorted(r["headers"]), "tools": [{"name": t["name"], "description": (t.get("description") or "")[:200]}
                                                     for t in r["tools"]]}


# ---------------------------------------------------------------- защита от запросов во внутреннюю сеть
def check_url(url):
    import os
    u = urlparse(url)
    if os.environ.get("AKKAIYN_ALLOW_LOCAL_MCP") == "1" and u.scheme in ("http", "https") and u.hostname:
        return
    if u.scheme not in ("https", "http") or not u.hostname:
        raise ValueError("Адрес должен начинаться с https://")
    host = u.hostname
    try:
        infos = socket.getaddrinfo(host, u.port or (443 if u.scheme == "https" else 80))
    except OSError:
        raise ValueError(f"Не удалось найти сервер {host}.")
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast or ip.is_unspecified:
            raise ValueError("Адреса внутренней сети и localhost запрещены.")


# ---------------------------------------------------------------- MCP: клиент
class MCPError(Exception):
    pass


class MCPClient:
    """Минимальный клиент MCP: Streamable HTTP (основной) и старый SSE-транспорт."""
    PROTOCOL = "2025-03-26"

    def __init__(self, url, headers=None, timeout=40):
        check_url(url)
        self.url = url
        self.headers = dict(headers or {})
        self.session = None
        self.post_url = url
        self.sse = None
        self.n = 0
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=15), follow_redirects=False)

    async def close(self):
        if self.sse:
            await self.sse.aclose()
        await self.http.aclose()

    def _h(self, extra=None):
        h = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json",
             "MCP-Protocol-Version": self.PROTOCOL, **self.headers}
        if self.session:
            h["Mcp-Session-Id"] = self.session
        return {**h, **(extra or {})}

    @staticmethod
    def _parse_sse(text, want_id):
        data = []
        for line in text.splitlines() + [""]:
            if line.startswith("data:"):
                data.append(line[5:].strip())
            elif not line.strip() and data:
                try:
                    msg = json.loads("\n".join(data))
                except ValueError:
                    msg = None
                data = []
                if isinstance(msg, dict) and msg.get("id") == want_id:
                    return msg
        return None

    async def _rpc(self, method, params=None, notify=False):
        body = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            body["params"] = params
        if not notify:
            self.n += 1
            body["id"] = self.n
        if self.sse is not None:
            return await self._rpc_sse(body, notify)
        r = await self.http.post(self.post_url, json=body, headers=self._h())
        if r.status_code in (404, 405) and method == "initialize" and self.sse is None:
            await self._open_sse()
            return await self._rpc_sse(body, notify)
        if r.status_code in (401, 403):
            raise MCPError(f"Сервер отказал в доступе ({r.status_code}). Проверь токен в заголовках.")
        if r.status_code >= 400:
            raise MCPError(f"Ошибка сервера {r.status_code}: {r.text[:200]}")
        sid = r.headers.get("mcp-session-id")
        if sid:
            self.session = sid
        if notify:
            return None
        ctype = r.headers.get("content-type", "")
        msg = self._parse_sse(r.text, body["id"]) if "text/event-stream" in ctype else (r.json() if r.content else None)
        return self._result(msg)

    @staticmethod
    def _result(msg):
        if not isinstance(msg, dict):
            raise MCPError("Сервер прислал непонятный ответ.")
        if msg.get("error"):
            e = msg["error"]
            raise MCPError(f"{e.get('message', 'ошибка')} ({e.get('code')})")
        return msg.get("result") or {}

    # старый транспорт: GET /sse -> событие endpoint -> POST туда, ответы приходят в поток
    async def _open_sse(self):
        self.sse_q = asyncio.Queue()
        ready = asyncio.get_running_loop().create_future()

        async def reader():
            try:
                async with self.http.stream("GET", self.url, headers={"Accept": "text/event-stream", **self.headers},
                                            timeout=httpx.Timeout(None, connect=15)) as resp:
                    if resp.status_code >= 400:
                        raise MCPError(f"SSE: ошибка {resp.status_code}")
                    event, data = "message", []
                    async for line in resp.aiter_lines():
                        if line.startswith("event:"):
                            event = line[6:].strip()
                        elif line.startswith("data:"):
                            data.append(line[5:].strip())
                        elif not line.strip() and data:
                            payload = "\n".join(data)
                            data = []
                            if event == "endpoint" and not ready.done():
                                from urllib.parse import urljoin
                                ep = urljoin(self.url, payload)
                                if urlparse(ep).hostname != urlparse(self.url).hostname:
                                    raise MCPError("SSE-сервер указал чужой адрес.")
                                self.post_url = ep
                                ready.set_result(True)
                            else:
                                try:
                                    await self.sse_q.put(json.loads(payload))
                                except ValueError:
                                    pass
                            event = "message"
            except Exception as e:
                if not ready.done():
                    ready.set_exception(e if isinstance(e, MCPError) else MCPError(f"SSE: {e}"))

        self.sse = asyncio.create_task(reader())
        self.sse.aclose = self._cancel_sse
        await asyncio.wait_for(ready, 20)

    async def _cancel_sse(self):
        self.sse.cancel()

    async def _rpc_sse(self, body, notify):
        r = await self.http.post(self.post_url, json=body, headers={"Content-Type": "application/json", **self.headers})
        if r.status_code >= 400:
            raise MCPError(f"Ошибка сервера {r.status_code}: {r.text[:200]}")
        if notify:
            return None
        deadline = time.time() + 60
        while time.time() < deadline:
            msg = await asyncio.wait_for(self.sse_q.get(), max(1, deadline - time.time()))
            if isinstance(msg, dict) and msg.get("id") == body["id"]:
                return self._result(msg)
        raise MCPError("Сервер не ответил вовремя.")

    async def start(self):
        await self._rpc("initialize", {"protocolVersion": self.PROTOCOL, "capabilities": {},
                                       "clientInfo": {"name": "AKKAIYN", "version": "2.2"}})
        await self._rpc("notifications/initialized", notify=True)

    async def tools(self):
        out, cursor = [], None
        for _ in range(5):
            res = await self._rpc("tools/list", {"cursor": cursor} if cursor else {})
            out += res.get("tools") or []
            cursor = res.get("nextCursor")
            if not cursor:
                break
        return out

    async def call(self, name, args):
        res = await self._rpc("tools/call", {"name": name, "arguments": args or {}})
        parts = []
        for c in res.get("content") or []:
            if c.get("type") == "text":
                parts.append(c.get("text", ""))
            elif c.get("type") == "resource":
                rr = c.get("resource") or {}
                parts.append(rr.get("text") or f"[ресурс {rr.get('uri', '')}]")
            elif c.get("type") == "image":
                parts.append("[картинка]")
            else:
                parts.append(json.dumps(c, ensure_ascii=False)[:2000])
        if res.get("structuredContent") and not parts:
            parts.append(json.dumps(res["structuredContent"], ensure_ascii=False))
        text = "\n".join(parts).strip() or "(пустой ответ)"
        return ("Ошибка: " if res.get("isError") else "") + text[:15000]


async def mcp_discover(url, headers):
    c = MCPClient(url, headers)
    try:
        await asyncio.wait_for(c.start(), 30)
        tools = await asyncio.wait_for(c.tools(), 30)
    finally:
        await c.close()
    return [{"name": t.get("name"), "description": (t.get("description") or "")[:1000],
             "inputSchema": t.get("inputSchema") or {"type": "object", "properties": {}}}
            for t in tools if t.get("name")]


async def mcp_call(url, headers, name, args):
    c = MCPClient(url, headers, timeout=90)
    try:
        await asyncio.wait_for(c.start(), 30)
        return await asyncio.wait_for(c.call(name, args), 120)
    finally:
        await c.close()


# ---------------------------------------------------------------- инструменты для ИИ
def _schema(s):
    s = s if isinstance(s, dict) else {}
    s = {k: v for k, v in s.items() if k not in ("$schema",)}
    s.setdefault("type", "object")
    s.setdefault("properties", {})
    return s


def tool_name(server, tool):
    return f"mcp_{slug(server, 16)}__{slug(tool, 40)}"[:64]


def build_tools(uid):
    """Возвращает (инструменты для модели, карта имя -> (сервер, имя инструмента на сервере), описание навыков)."""
    tools, route = [], {}
    for srv in mcp_list(uid, True):
        for t in srv["tools"]:
            if len(tools) >= MAX_MCP_TOOLS:
                break
            n = tool_name(srv["name"], t["name"])
            if n in route:
                continue
            route[n] = (srv, t["name"])
            tools.append({"type": "function", "function": {
                "name": n, "description": f"[MCP {srv['name']}] {(t.get('description') or t['name'])[:900]}",
                "parameters": _schema(t.get("inputSchema"))}})
    skills = skills_list(uid, True)
    return tools, route, skills


SKILL_TOOL = {"type": "function", "function": {
    "name": "use_skill", "description": "Загрузить полную инструкцию навыка по названию. Вызывай, когда задача подходит под описание навыка.",
    "parameters": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}}}


# ---------------------------------------------------------------- плагины
def plugins_list(uid):
    rows = db.q("SELECT id, name, description, version, created_at FROM plugins WHERE user_id=%s ORDER BY id", (uid,), many=True)
    for r in rows:
        r["skills"] = db.q("SELECT COUNT(*) AS n FROM skills WHERE plugin_id=%s", (r["id"],), one=True)["n"]
        r["mcp"] = db.q("SELECT COUNT(*) AS n FROM mcp_servers WHERE plugin_id=%s", (r["id"],), one=True)["n"]
    return rows


def validate_manifest(m):
    if not isinstance(m, dict):
        raise ValueError("Манифест плагина должен быть JSON-объектом.")
    name = str(m.get("name", "")).strip()[:60]
    if not name:
        raise ValueError("В манифесте нет поля name.")
    skills = m.get("skills") or []
    mcps = m.get("mcp") or m.get("mcpServers") or []
    if isinstance(mcps, dict):  # формат {"имя": {"url": ...}}
        mcps = [{"name": k, **(v if isinstance(v, dict) else {})} for k, v in mcps.items()]
    if not isinstance(skills, list) or not isinstance(mcps, list):
        raise ValueError("skills и mcp должны быть списками.")
    if not skills and not mcps:
        raise ValueError("В плагине нет ни навыков, ни MCP-серверов.")
    for s in skills:
        if not isinstance(s, dict) or not s.get("name") or not s.get("description") or not (s.get("body") or s.get("instructions")):
            raise ValueError("У каждого навыка нужны name, description и body.")
    for s in mcps:
        if not isinstance(s, dict) or not s.get("name") or not s.get("url"):
            raise ValueError("У каждого MCP-сервера нужны name и url.")
    return name, skills, mcps


def plugin_install(uid, manifest):
    name, skills, mcps = validate_manifest(manifest)
    if any(p["name"].lower() == name.lower() for p in plugins_list(uid)):
        raise ValueError(f"Плагин «{name}» уже установлен.")
    for s in mcps:
        check_url(str(s["url"]))
    pid = _insert("plugins", {"user_id": uid, "name": name, "description": str(manifest.get("description", ""))[:300],
                              "version": str(manifest.get("version", ""))[:20],
                              "manifest": json.dumps(manifest, ensure_ascii=False)[:60000], "created_at": time.time()})
    try:
        for s in skills:
            skill_add(uid, s["name"], s["description"], s.get("body") or s.get("instructions"), pid)
        added = []
        for s in mcps:
            added.append(mcp_add(uid, s["name"], s["url"], s.get("headers") or {}, s.get("confirm", True), pid))
    except Exception:
        plugin_delete(uid, pid)
        raise
    return pid, added


def plugin_delete(uid, pid):
    db.q("DELETE FROM skills WHERE user_id=%s AND plugin_id=%s", (uid, pid))
    db.q("DELETE FROM mcp_servers WHERE user_id=%s AND plugin_id=%s", (uid, pid))
    db.q("DELETE FROM plugins WHERE user_id=%s AND id=%s", (uid, pid))


# Встроенный каталог (только навыки — без сторонних серверов)
CATALOG = [
    {"id": "study", "name": "Учёба", "version": "1.0", "description": "Конспекты, тесты для самопроверки и объяснение тем простыми словами.",
     "skills": [
         {"name": "Конспект", "description": "Сделать конспект документа, статьи или темы.",
          "body": "1. Если есть документ — прочитай его (read_document) целиком по частям.\n2. Структура: заголовок; «Коротко» — 3–5 предложений; «Главное» — пункты с ключевыми понятиями **жирным**; «Определения»; «Что запомнить» — 5 пунктов.\n3. Пиши своими словами, без воды. Указывай страницы документа, откуда взято."},
         {"name": "Тест", "description": "Составить тест для самопроверки по теме или документу и проверить ответы.",
          "body": "1. Составь 5–10 вопросов с вариантами A–D, по возрастанию сложности. Правильные ответы НЕ показывай сразу.\n2. Попроси пользователя ответить списком (например: 1A 2C ...).\n3. Проверь: счёт, разбор каждой ошибки в 1–2 предложения, что повторить."},
         {"name": "Объясни просто", "description": "Объяснить сложную тему просто, с примерами.",
          "body": "Объясняй в 3 слоя: 1) одно предложение сути; 2) аналогия из жизни; 3) подробнее с примером. В конце — 2 вопроса для проверки понимания."}]},
    {"id": "writer", "name": "Тексты и письма", "version": "1.0", "description": "Деловые письма, посты и редактура текста.",
     "skills": [
         {"name": "Деловое письмо", "description": "Написать деловое письмо или официальное обращение.",
          "body": "Уточни (если не ясно): кому, цель, срок. Структура: тема письма; обращение; 1 абзац — суть; 1–2 абзаца — детали; чёткая просьба/следующий шаг; подпись. Вежливо, без канцелярита. Дай 2 варианта: строгий и дружелюбный."},
         {"name": "Редактор", "description": "Отредактировать текст: грамматика, стиль, сокращение.",
          "body": "Исправь ошибки, убери повторы и воду, сохрани смысл и голос автора. Выведи итоговый текст, затем коротко — список главных правок."},
         {"name": "Пост для соцсетей", "description": "Написать пост для Instagram, Telegram или VK.",
          "body": "Первая строка — цепляющая. 3–6 коротких абзацев, эмодзи умеренно, в конце — призыв к действию и 3–6 хэштегов. Дай 2 варианта разной длины."}]},
    {"id": "dev", "name": "Разработчик", "version": "1.0", "description": "Код-ревью, поиск ошибок и объяснение кода.",
     "skills": [
         {"name": "Код-ревью", "description": "Проверить код: ошибки, безопасность, читаемость.",
          "body": "Разбери код по пунктам: 1) ошибки и баги (с номерами строк); 2) безопасность; 3) производительность; 4) читаемость. Для каждого — конкретное исправление кодом. В конце — итог: что исправить в первую очередь."},
         {"name": "Отладка", "description": "Найти причину ошибки по тексту ошибки или описанию.",
          "body": "1. Объясни, что означает ошибка. 2. Перечисли вероятные причины по убыванию. 3. Для главной — шаги проверки и исправленный код. Если есть доступ к ПК — можно прочитать файл (read_file) и выполнить команду (run_command) для проверки."}]},
]


def catalog():
    return [{"id": c["id"], "name": c["name"], "description": c["description"], "version": c["version"],
             "skills": [s["name"] for s in c.get("skills", [])], "mcp": [s["name"] for s in c.get("mcp", [])]} for c in CATALOG]


def catalog_manifest(cid):
    for c in CATALOG:
        if c["id"] == cid:
            return {k: v for k, v in c.items() if k != "id"}
    return None
