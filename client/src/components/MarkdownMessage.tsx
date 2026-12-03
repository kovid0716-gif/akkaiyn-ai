import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`\n]+`|https?:\/\/[^\s)]+)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={idx} className="font-bold text-[#eceef4]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={idx}
          className="rounded-md border border-[#20242f] bg-[#0f1219] px-1.5 py-0.5 font-mono text-[13px] text-[#8fb6ff]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (/^https?:\/\//.test(part)) {
      return (
        <a
          key={idx}
          href={part}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[#8fb6ff] underline decoration-[#8fb6ff]/40 underline-offset-2 hover:brightness-110"
        >
          {part}
        </a>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

const CodeBlock: React.FC<{ code: string; lang?: string }> = ({ code, lang }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-[#20242f] bg-[#0f1219]">
      <div className="flex items-center justify-between border-b border-[#20242f] bg-[#13161f] px-3 py-1.5 text-[12px] text-[#8b91a1]">
        <span className="font-mono">{lang || "code"}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[#eceef4] transition hover:bg-[#191d29]"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-[#3ecf8e]" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Скопировано" : "Копировать"}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[13px] leading-relaxed text-[#eceef4]">
        <code>{code}</code>
      </pre>
    </div>
  );
};

export const MarkdownMessage: React.FC<{ text: string }> = ({ text }) => {
  const segments = text.split(/(```[\w-]*\n[\s\S]*?```)/g);

  return (
    <div className="space-y-2 text-[15px] leading-[1.6] text-[#eceef4]">
      {segments.map((seg, idx) => {
        if (seg.startsWith("```") && seg.endsWith("```")) {
          const match = seg.match(/^```([\w-]*)\n([\s\S]*?)```$/);
          const lang = match?.[1] ?? "";
          const code = (match?.[2] ?? seg.slice(3, -3)).replace(/\n$/, "");
          return <CodeBlock key={idx} code={code} lang={lang} />;
        }

        const paragraphs = seg.trim().split(/\n{2,}/);
        return paragraphs.map((p, pIdx) => {
          if (!p.trim()) return null;
          const lines = p.split("\n");
          if (lines.every((l) => /^\s*[-*•]\s+/.test(l))) {
            return (
              <ul key={`${idx}-${pIdx}`} className="list-disc space-y-1 pl-5">
                {lines.map((l, lIdx) => (
                  <li key={lIdx}>{renderInline(l.replace(/^\s*[-*•]\s+/, ""))}</li>
                ))}
              </ul>
            );
          }
          if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
            return (
              <ol key={`${idx}-${pIdx}`} className="list-decimal space-y-1 pl-5">
                {lines.map((l, lIdx) => (
                  <li key={lIdx}>{renderInline(l.replace(/^\s*\d+[.)]\s+/, ""))}</li>
                ))}
              </ol>
            );
          }
          if (lines.length === 1 && /^#{1,4}\s+/.test(p)) {
            return (
              <h4 key={`${idx}-${pIdx}`} className="text-[16px] font-bold text-[#eceef4]">
                {renderInline(p.replace(/^#{1,4}\s+/, ""))}
              </h4>
            );
          }
          return (
            <p key={`${idx}-${pIdx}`} className="whitespace-pre-wrap">
              {renderInline(p)}
            </p>
          );
        });
      })}
    </div>
  );
};
