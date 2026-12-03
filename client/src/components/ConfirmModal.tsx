import React from "react";
import { Check, ShieldAlert, X } from "lucide-react";

export interface ConfirmRequest {
  id: string;
  action: string;
  description: string;
  risk?: "high" | "medium";
}

interface Props {
  request: ConfirmRequest | null;
  onReply: (approved: boolean) => void;
}

export const ConfirmModal: React.FC<Props> = ({ request, onReply }) => {
  if (!request) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-[20px] border border-[#2a2f3c] bg-[#13161f] p-5 shadow-2xl">
        <div className="mb-3 flex items-center gap-2.5 text-[#f2b84b]">
          <ShieldAlert className="h-5 w-5 shrink-0" />
          <h3 className="text-[16px] font-bold text-[#eceef4]">Подтверждение действия</h3>
        </div>
        <div className="mb-2 font-mono text-xs text-[#8fb6ff]">{request.action}</div>
        <pre className="mb-5 max-h-48 overflow-auto whitespace-pre-wrap rounded-xl border border-[#20242f] bg-[#0f1219] p-3 font-mono text-xs leading-relaxed text-[#eceef4]">
          {request.description}
        </pre>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => onReply(false)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#2a2f3c] bg-[#191d29] px-4 py-2 text-xs font-semibold text-[#eceef4] transition hover:brightness-110"
          >
            <X className="h-3.5 w-3.5" />
            Отклонить
          </button>
          <button
            type="button"
            onClick={() => onReply(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[linear-gradient(135deg,#8fb6ff_0%,#b49cff_100%)] px-4 py-2 text-xs font-bold text-[#0a0d18] transition hover:brightness-110"
          >
            <Check className="h-3.5 w-3.5" />
            Разрешить
          </button>
        </div>
      </div>
    </div>
  );
};
