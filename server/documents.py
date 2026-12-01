"""Документы, загруженные в панель: извлечение текста и поиск по ним."""
import io
import re

MAX_DOCS = 20
MAX_CHARS = 400_000
DOCS = {}  # имя -> список страниц (строк)


def extract(name, data):
    low = name.lower()
    if low.endswith(".pdf"):
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(data))
        pages = [(p.extract_text() or "").strip() for p in reader.pages]
    elif low.endswith(".docx"):
        import docx
        d = docx.Document(io.BytesIO(data))
        parts = [p.text for p in d.paragraphs]
        for t in d.tables:
            for row in t.rows:
                parts.append(" | ".join(c.text.strip() for c in row.cells))
        text = "\n".join(parts)
        pages = [text[i:i + 3000] for i in range(0, len(text), 3000)] or [""]
    elif low.endswith((".txt", ".md", ".csv", ".json", ".py", ".html", ".log")):
        text = data.decode("utf-8", errors="replace")
        pages = [text[i:i + 3000] for i in range(0, len(text), 3000)] or [""]
    else:
        raise ValueError("Поддерживаются PDF, DOCX и текстовые файлы.")
    total = 0
    out = []
    for p in pages:
        if total >= MAX_CHARS:
            break
        out.append(p[: MAX_CHARS - total])
        total += len(out[-1])
    if not any(p.strip() for p in out):
        raise ValueError("В файле не найден текст (возможно, это скан).")
    return out


def add(name, data):
    pages = extract(name, data)
    if name not in DOCS and len(DOCS) >= MAX_DOCS:
        DOCS.pop(next(iter(DOCS)))
    DOCS[name] = pages
    return len(pages)


def listing():
    if not DOCS:
        return "Загруженных документов нет."
    return "\n".join(f"- {n} ({len(p)} стр./частей)" for n, p in DOCS.items())


def _find(name):
    if name in DOCS:
        return name
    low = (name or "").lower()
    for n in DOCS:
        if low and low in n.lower():
            return n
    return None


def read(name, start_page=1, count=5):
    n = _find(name)
    if not n:
        return f"Документ «{name}» не найден. Есть:\n{listing()}"
    pages = DOCS[n]
    start = max(1, int(start_page or 1))
    count = max(1, min(int(count or 5), 10))
    chunk = pages[start - 1:start - 1 + count]
    if not chunk:
        return f"В «{n}» всего {len(pages)} стр."
    body = "\n\n".join(f"[{n}, стр. {start + i}]\n{t}" for i, t in enumerate(chunk))
    rest = len(pages) - (start - 1 + len(chunk))
    if rest > 0:
        body += f"\n\n…ещё {rest} стр. (вызови read_document с start_page={start + len(chunk)})"
    return body[:24000]


def search(query, name=None):
    words = [w for w in re.findall(r"\w{3,}", (query or "").lower())]
    if not words:
        return "Пустой запрос."
    names = [_find(name)] if name else list(DOCS)
    hits = []
    for n in names:
        if not n:
            continue
        for i, page in enumerate(DOCS[n], 1):
            low = page.lower()
            score = sum(low.count(w) for w in words)
            if score:
                pos = min((low.find(w) for w in words if w in low), default=0)
                snippet = page[max(0, pos - 300):pos + 700].replace("\n", " ")
                hits.append((score, n, i, snippet))
    if not hits:
        return "Ничего не найдено."
    hits.sort(key=lambda h: -h[0])
    return "\n\n".join(f"[{n}, стр. {i}] …{s}…" for _, n, i, s in hits[:6])
