const MAX_CHARS = 400_000;

function chunkText(text: string, size = 3000): string[] {
  if (!text) return [""];
  const pages: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    pages.push(text.slice(i, i + size));
  }
  return pages.length ? pages : [""];
}

export async function extract(name: string, data: Buffer): Promise<string[]> {
  const low = name.toLowerCase();
  let pages: string[];

  if (low.endsWith(".pdf")) {
    const { PDFParse } = await import("pdf-parse");
    const parser = new PDFParse({ data });
    try {
      const res = await parser.getText();
      pages = res.pages.map((p) => (p.text || "").trim());
    } finally {
      await parser.destroy().catch(() => {});
    }
  } else if (low.endsWith(".docx")) {
    const mammoth = await import("mammoth");
    const res = await mammoth.extractRawText({ buffer: data });
    pages = chunkText(res.value || "");
  } else if (/\.(txt|md|csv|json|py|ts|js|html|log)$/i.test(low)) {
    const text = data.toString("utf-8");
    pages = chunkText(text);
  } else {
    throw new Error("Поддерживаются PDF, DOCX и текстовые файлы.");
  }

  let total = 0;
  const out: string[] = [];
  for (const p of pages) {
    if (total >= MAX_CHARS) break;
    const slice = p.slice(0, MAX_CHARS - total);
    out.push(slice);
    total += slice.length;
  }
  if (!out.some((p) => p.trim())) {
    throw new Error("В файле не найден текст (возможно, это скан).");
  }
  return out;
}

export function listing(DOCS: Record<string, string[]>): string {
  const entries = Object.entries(DOCS);
  if (!entries.length) return "Загруженных документов нет.";
  return entries.map(([n, p]) => `- ${n} (${p.length} стр./частей)`).join("\n");
}

function findDoc(DOCS: Record<string, string[]>, name?: string): string | null {
  if (!name) return null;
  if (name in DOCS) return name;
  const low = name.toLowerCase();
  for (const n of Object.keys(DOCS)) {
    if (low && n.toLowerCase().includes(low)) return n;
  }
  return null;
}

export function read(
  DOCS: Record<string, string[]>,
  name: string,
  startPage = 1,
  count = 5
): string {
  const n = findDoc(DOCS, name);
  if (!n) return `Документ «${name}» не найден. Есть:\n${listing(DOCS)}`;
  const pages = DOCS[n];
  const start = Math.max(1, Math.trunc(Number(startPage) || 1));
  const cnt = Math.max(1, Math.min(Math.trunc(Number(count) || 5), 10));
  const chunk = pages.slice(start - 1, start - 1 + cnt);
  if (!chunk.length) return `В «${n}» всего ${pages.length} стр.`;
  let body = chunk.map((t, i) => `[${n}, стр. ${start + i}]\n${t}`).join("\n\n");
  const rest = pages.length - (start - 1 + chunk.length);
  if (rest > 0) {
    body += `\n\n…ещё ${rest} стр. (вызови read_document с start_page=${start + chunk.length})`;
  }
  return body.slice(0, 24000);
}

export function search(DOCS: Record<string, string[]>, query: string, name?: string): string {
  const words = (query || "").toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? [];
  if (!words.length) return "Пустой запрос.";
  const names = name ? [findDoc(DOCS, name)] : Object.keys(DOCS);
  const hits: Array<{ score: number; n: string; i: number; snippet: string }> = [];
  for (const n of names) {
    if (!n) continue;
    const pages = DOCS[n] ?? [];
    pages.forEach((page, idx) => {
      const low = page.toLowerCase();
      let score = 0;
      let minPos = -1;
      for (const w of words) {
        let pos = low.indexOf(w);
        if (pos !== -1 && (minPos === -1 || pos < minPos)) minPos = pos;
        while (pos !== -1) {
          score++;
          pos = low.indexOf(w, pos + w.length);
        }
      }
      if (score > 0) {
        const p = minPos >= 0 ? minPos : 0;
        const snippet = page.slice(Math.max(0, p - 300), p + 700).replace(/\n/g, " ");
        hits.push({ score, n, i: idx + 1, snippet });
      }
    });
  }
  if (!hits.length) return "Ничего не найдено.";
  hits.sort((a, b) => b.score - a.score);
  return hits
    .slice(0, 6)
    .map((h) => `[${h.n}, стр. ${h.i}] …${h.snippet}…`)
    .join("\n\n");
}
