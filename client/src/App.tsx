import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  FileUp,
  ImagePlus,
  KeyRound,
  Loader2,
  LogOut,
  Menu,
  MessageSquare,
  Mic,
  MicOff,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { ConfirmModal, type ConfirmRequest } from "./components/ConfirmModal.tsx";
import { MarkdownMessage } from "./components/MarkdownMessage.tsx";

interface UserProfile {
  id: number;
  login: string;
  role: "owner" | "user";
  agent_key: string;
  daily_limit: number;
  auto_approve: boolean;
  used_today: number;
}

interface ChatSummary {
  id: number;
  title: string;
  updated_at: number;
}

interface StepItem {
  id: string;
  tool: string;
  detail: string;
  status: string;
}

interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  text: string;
  images?: string[];
  steps?: StepItem[];
}

interface MemoryItem {
  id: number;
  text: string;
  created_at: number;
}

interface SkillItem {
  id: number;
  name: string;
  description: string;
  body: string;
  enabled: number;
  plugin_id: number | null;
}

interface McpItem {
  id: number;
  name: string;
  url: string;
  enabled: boolean;
  confirm: boolean;
  status: string;
  tools: Array<{ name: string; description: string }>;
}

interface PluginItem {
  id: number;
  name: string;
  description: string;
  version: string;
  skills: number;
}

interface CatalogItem {
  id: string;
  name: string;
  description: string;
  version: string;
  skills: string[];
}

interface OwnerUserRow {
  id: number;
  login: string;
  role: string;
  daily_limit: number;
  blocked: number;
  used_today: number;
}

interface InviteRow {
  code: string;
  note: string;
  used_by: string | null;
}

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

async function apiJson<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...opts,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.detail ?? `Ошибка ${res.status}`));
  }
  return data as T;
}

async function fileToResizedJpegBase64(file: File): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Не удалось прочитать изображение"));
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Повреждённое изображение"));
    el.src = dataUrl;
  });
  const maxDim = 1024;
  const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return dataUrl.split(",")[1] ?? "";
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.85).split(",")[1] ?? "";
}

export default function App() {
  const wsRef = useRef<WebSocket | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const imgInputRef = useRef<HTMLInputElement | null>(null);
  const recRef = useRef<SpeechRecognitionInstance | null>(null);

  // Auth states
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [needSetup, setNeedSetup] = useState(false);
  const [authTab, setAuthTab] = useState<"login" | "register">("login");
  const [authLogin, setAuthLogin] = useState("");
  const [authPass, setAuthPass] = useState("");
  const [authInvite, setAuthInvite] = useState("");
  const [authErr, setAuthErr] = useState("");
  const [authBusy, setAuthBusy] = useState(false);

  // App states
  const [user, setUser] = useState<UserProfile | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [activeChatId, setActiveChatId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [docs, setDocs] = useState<string[]>([]);
  const [memory, setMemory] = useState<MemoryItem[]>([]);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [mcpList, setMcpList] = useState<McpItem[]>([]);
  const [plugins, setPlugins] = useState<PluginItem[]>([]);
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [agentOnline, setAgentOnline] = useState(false);
  const [agentHost, setAgentHost] = useState("");

  // UI states
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [editingChatId, setEditingChatId] = useState<number | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [inputText, setInputText] = useState("");
  const [attachedImages, setAttachedImages] = useState<string[]>([]);
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [liveSteps, setLiveSteps] = useState<StepItem[]>([]);
  const [errorBanner, setErrorBanner] = useState("");
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null);

  // Cabinet modal
  const [cabinetOpen, setCabinetOpen] = useState(false);
  const [cabinetTab, setCabinetTab] = useState<"memory" | "skills" | "mcp" | "agent" | "owner">("memory");
  const [memInput, setMemInput] = useState("");
  const [skillName, setSkillName] = useState("");
  const [skillDesc, setSkillDesc] = useState("");
  const [skillBody, setSkillBody] = useState("");
  const [mcpName, setMcpName] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpConfirm, setMcpConfirm] = useState(true);
  const [newPassword, setNewPassword] = useState("");
  const [keyCopied, setKeyCopied] = useState(false);
  const [ownerUsers, setOwnerUsers] = useState<OwnerUserRow[]>([]);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [inviteNote, setInviteNote] = useState("");

  const loadChatMessages = useCallback(async (cid: number) => {
    try {
      const data = await apiJson<{ chat: ChatSummary; messages: ChatMsg[] }>(`/api/chats/${cid}`);
      setActiveChatId(cid);
      setMessages(data.messages ?? []);
      setLiveSteps([]);
    } catch (e) {
      setErrorBanner((e as Error).message);
    }
  }, []);

  const loadMe = useCallback(async () => {
    try {
      const me = await apiJson<{
        user: UserProfile;
        chats: ChatSummary[];
        docs: string[];
        memory: MemoryItem[];
        skills: SkillItem[];
        mcp: McpItem[];
        plugins: PluginItem[];
        catalog: CatalogItem[];
        agent_online: boolean;
        agent_info?: { host?: string };
      }>("/api/me");
      setUser(me.user);
      setChats(me.chats);
      setDocs(me.docs);
      setMemory(me.memory);
      setSkills(me.skills);
      setMcpList(me.mcp);
      setPlugins(me.plugins);
      setCatalog(me.catalog);
      setAgentOnline(me.agent_online);
      setAgentHost(me.agent_info?.host ?? "");
      if (me.chats.length > 0) {
        await loadChatMessages(me.chats[0].id);
      }
      return true;
    } catch {
      setUser(null);
      return false;
    }
  }, [loadChatMessages]);

  useEffect(() => {
    const boot = async () => {
      setCheckingAuth(true);
      const ok = await loadMe();
      if (!ok) {
        const st = await apiJson<{ need_setup: boolean }>("/api/auth/status").catch(() => ({
          need_setup: false,
        }));
        setNeedSetup(st.need_setup);
      }
      setCheckingAuth(false);
    };
    void boot();
  }, [loadMe]);

  useEffect(() => {
    if (!user) return;
    let closed = false;
    let timer: number | undefined;

    const connect = () => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/panel`);
      wsRef.current = ws;

      ws.onmessage = (ev) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === "agent_status") {
          setAgentOnline(Boolean(msg.online));
          const info = (msg.info ?? {}) as { host?: string };
          setAgentHost(info.host ?? "");
        } else if (msg.type === "busy") {
          setBusy(Boolean(msg.value));
          if (msg.value) setLiveSteps([]);
          if (typeof msg.used_today === "number") {
            setUser((prev) => (prev ? { ...prev, used_today: msg.used_today as number } : prev));
          }
        } else if (msg.type === "step") {
          const st = msg.step as StepItem;
          if (!st) breakOrReturn();
          setLiveSteps((prev) => {
            const idx = prev.findIndex((x) => x.id === st.id);
            if (idx >= 0) {
              const copy = [...prev];
              copy[idx] = st;
              return copy;
            }
            return [...prev, st];
          });
        } else if (msg.type === "assistant_msg") {
          const m = msg.message as ChatMsg;
          const cid = Number(msg.chat_id);
          setActiveChatId((curr) => {
            if (curr === cid && m) {
              setMessages((prev) => [...prev, m]);
            }
            return curr;
          });
          setLiveSteps([]);
          void apiJson<ChatSummary[]>("/api/chats").then(setChats).catch(() => {});
        } else if (msg.type === "error") {
          setErrorBanner(String(msg.text ?? "Ошибка"));
        } else if (msg.type === "confirm_request") {
          if (msg.payload) setConfirmReq(msg.payload as ConfirmRequest);
        } else if (msg.type === "memory_updated") {
          void apiJson<MemoryItem[]>("/api/memory").then(setMemory).catch(() => {});
        }
      };

      ws.onclose = () => {
        if (!closed) timer = window.setTimeout(connect, 2500);
      };
    };

    const breakOrReturn = () => {};
    connect();
    return () => {
      closed = true;
      if (timer) window.clearTimeout(timer);
      wsRef.current?.close();
    };
  }, [user]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, liveSteps]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthErr("");
    setAuthBusy(true);
    try {
      if (needSetup) {
        await apiJson("/api/auth/setup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ login: authLogin, password: authPass }),
        });
      } else if (authTab === "login") {
        await apiJson("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ login: authLogin, password: authPass }),
        });
      } else {
        await apiJson("/api/auth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ login: authLogin, password: authPass, invite: authInvite }),
        });
      }
      setNeedSetup(false);
      await loadMe();
    } catch (err) {
      setAuthErr((err as Error).message);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    await apiJson("/api/auth/logout", { method: "POST" }).catch(() => {});
    wsRef.current?.close();
    setUser(null);
    setMessages([]);
    setChats([]);
    const st = await apiJson<{ need_setup: boolean }>("/api/auth/status").catch(() => ({
      need_setup: false,
    }));
    setNeedSetup(st.need_setup);
  };

  const handleNewChat = async () => {
    try {
      const c = await apiJson<ChatSummary>("/api/chats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Новый чат" }),
      });
      setChats((prev) => [c, ...prev]);
      await loadChatMessages(c.id);
      setSidebarOpen(false);
    } catch (e) {
      setErrorBanner((e as Error).message);
    }
  };

  const handleRenameChat = async (cid: number) => {
    const clean = editingTitle.trim();
    setEditingChatId(null);
    if (!clean) return;
    try {
      const updated = await apiJson<ChatSummary>(`/api/chats/${cid}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: clean }),
      });
      setChats((prev) => prev.map((c) => (c.id === cid ? updated : c)));
    } catch (e) {
      setErrorBanner((e as Error).message);
    }
  };

  const handleDeleteChat = async (cid: number) => {
    try {
      await apiJson(`/api/chats/${cid}`, { method: "DELETE" });
      const next = chats.filter((c) => c.id !== cid);
      if (!next.length) {
        await handleNewChat();
      } else {
        setChats(next);
        if (activeChatId === cid) await loadChatMessages(next[0].id);
      }
    } catch (e) {
      setErrorBanner((e as Error).message);
    }
  };

  const sendMessage = (overrideText?: string) => {
    const text = (overrideText ?? inputText).trim();
    const imgs = overrideText ? [] : attachedImages;
    if ((!text && !imgs.length) || !activeChatId) return;
    if (busy) {
      setErrorBanner("Дождитесь завершения текущего ответа.");
      return;
    }
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setErrorBanner("Нет соединения с сервером.");
      return;
    }
    ws.send(
      JSON.stringify({
        type: "chat",
        chat_id: activeChatId,
        text,
        images: imgs,
      })
    );
    setMessages((prev) => [
      ...prev,
      {
        id: `u-${Date.now()}`,
        role: "user",
        text: text || "Проанализируй изображение",
        images: imgs.length ? imgs : undefined,
      },
    ]);
    if (!overrideText) {
      setInputText("");
      setAttachedImages([]);
    }
    setErrorBanner("");
  };

  const handleUploadDoc = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const fd = new FormData();
    fd.append("file", file);
    try {
      const res = await fetch("/api/upload", {
        method: "POST",
        credentials: "include",
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Ошибка загрузки файла");
      setDocs(data.docs ?? []);
      setErrorBanner("");
    } catch (err) {
      setErrorBanner((err as Error).message);
    }
  };

  const handleDeleteDoc = async (name: string) => {
    try {
      const data = await apiJson<{ docs: string[] }>(`/api/docs/${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      setDocs(data.docs ?? []);
    } catch (e) {
      setErrorBanner((e as Error).message);
    }
  };

  const handleAttachImages = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []).slice(0, 4 - attachedImages.length);
    e.target.value = "";
    if (!files.length) return;
    try {
      const list = await Promise.all(files.map(fileToResizedJpegBase64));
      setAttachedImages((prev) => [...prev, ...list].slice(0, 4));
    } catch (err) {
      setErrorBanner((err as Error).message);
    }
  };

  const toggleVoice = () => {
    if (listening) {
      recRef.current?.stop();
      setListening(false);
      return;
    }
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) {
      setErrorBanner("Голосовой ввод не поддерживается в этом браузере.");
      return;
    }
    const rec = new Ctor();
    rec.lang = "ru-RU";
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (ev) => {
      const tr = ev.results?.[0]?.[0]?.transcript ?? "";
      if (tr) setInputText((prev) => (prev ? `${prev} ${tr}` : tr));
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    recRef.current = rec;
    setListening(true);
    rec.start();
  };

  const openCabinet = async (tab: typeof cabinetTab = "memory") => {
    setCabinetTab(tab);
    setCabinetOpen(true);
    if (user?.role === "owner") {
      void apiJson<{ users: OwnerUserRow[]; invites: InviteRow[] }>("/api/owner/users")
        .then((d) => {
          setOwnerUsers(d.users);
          setInvites(d.invites);
        })
        .catch(() => {});
    }
  };

  if (checkingAuth) {
    return (
      <div className="flex h-full items-center justify-center bg-[#08090d] text-[#8b91a1]">
        <Loader2 className="h-6 w-6 animate-spin text-[#8fb6ff]" />
      </div>
    );
  }

  // ---------------------------------------------------------------- Auth Screen
  if (!user) {
    return (
      <div
        className="flex min-h-full items-center justify-center p-6"
        style={{
          background:
            "radial-gradient(900px 500px at 50% -10%,#1d2540 0%,transparent 60%),radial-gradient(600px 400px at 90% 110%,#2a1f45 0%,transparent 60%),#08090d",
        }}
      >
        <div className="w-full max-w-[400px] rounded-[24px] border border-[#2a2f3c] bg-[#11141ccc] p-[30px_26px] shadow-[0_30px_80px_#0008] backdrop-blur-[14px]">
          <div className="mb-[22px] flex items-center gap-[14px]">
            <img
              src="/icon.svg"
              alt="AKKAIYN AI"
              className="h-[50px] w-[50px] rounded-[14px] shadow-[0_8px_24px_#8fb6ff22]"
            />
            <div>
              <b className="block text-[21px] font-extrabold tracking-[0.08em] text-[#eceef4]">
                AKKAIYN AI
              </b>
              <small className="block text-[13px] font-medium text-[#8b91a1]">
                {needSetup ? "Первый запуск · Владелец" : "Умный помощник"}
              </small>
            </div>
          </div>

          {!needSetup && (
            <div className="mb-4 flex rounded-[13px] border border-[#20242f] bg-[#0f1219] p-1">
              <button
                type="button"
                onClick={() => {
                  setAuthTab("login");
                  setAuthErr("");
                }}
                className={`flex-1 rounded-[9px] py-2 text-sm font-semibold transition ${
                  authTab === "login"
                    ? "bg-[#191d29] text-[#eceef4] shadow-[0_2px_8px_#0005]"
                    : "text-[#8b91a1]"
                }`}
              >
                Вход
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthTab("register");
                  setAuthErr("");
                }}
                className={`flex-1 rounded-[9px] py-2 text-sm font-semibold transition ${
                  authTab === "register"
                    ? "bg-[#191d29] text-[#eceef4] shadow-[0_2px_8px_#0005]"
                    : "text-[#8b91a1]"
                }`}
              >
                Регистрация
              </button>
            </div>
          )}

          <form onSubmit={handleAuthSubmit}>
            <div className="mb-3">
              <label className="mb-1.5 block text-[12.5px] font-semibold text-[#8b91a1]">
                Логин
              </label>
              <input
                type="text"
                value={authLogin}
                onChange={(e) => setAuthLogin(e.target.value)}
                required
                placeholder="Например, admin"
                className="w-full rounded-[12px] border border-[#20242f] bg-[#0f1219] px-[13px] py-[11px] text-[#eceef4] outline-none focus:border-[#4b5f8c] focus:shadow-[0_0_0_3px_#8fb6ff1f]"
              />
            </div>

            <div className="mb-3">
              <label className="mb-1.5 block text-[12.5px] font-semibold text-[#8b91a1]">
                Пароль
              </label>
              <input
                type="password"
                value={authPass}
                onChange={(e) => setAuthPass(e.target.value)}
                required
                placeholder="Минимум 4 символа"
                className="w-full rounded-[12px] border border-[#20242f] bg-[#0f1219] px-[13px] py-[11px] text-[#eceef4] outline-none focus:border-[#4b5f8c] focus:shadow-[0_0_0_3px_#8fb6ff1f]"
              />
            </div>

            {!needSetup && authTab === "register" && (
              <div className="mb-3">
                <label className="mb-1.5 block text-[12.5px] font-semibold text-[#8b91a1]">
                  Код приглашения
                </label>
                <input
                  type="text"
                  value={authInvite}
                  onChange={(e) => setAuthInvite(e.target.value)}
                  required
                  placeholder="XXXX-XXXX-XXXX"
                  className="w-full rounded-[12px] border border-[#20242f] bg-[#0f1219] px-[13px] py-[11px] font-mono text-[#eceef4] outline-none focus:border-[#4b5f8c] focus:shadow-[0_0_0_3px_#8fb6ff1f]"
                />
              </div>
            )}

            <div className="my-2 min-h-[20px] text-[13.5px] text-[#f0656a]">{authErr}</div>

            <button
              type="submit"
              disabled={authBusy}
              className="flex w-full items-center justify-center gap-2 rounded-[12px] bg-[linear-gradient(135deg,#8fb6ff_0%,#b49cff_100%)] px-4 py-[11px] text-[15px] font-bold text-[#0a0d18] transition hover:brightness-105 disabled:opacity-60"
            >
              {authBusy && <Loader2 className="h-4 w-4 animate-spin" />}
              {needSetup
                ? "Создать владельца и войти"
                : authTab === "login"
                  ? "Войти"
                  : "Зарегистрироваться"}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const activeChat = chats.find((c) => c.id === activeChatId);

  const sidebarBody = (
    <div className="flex h-full flex-col bg-[#0d0f15] p-3">
      {/* Brand + New chat */}
      <div className="mb-3 flex items-center justify-between px-1">
        <div className="flex items-center gap-2.5">
          <img src="/icon.svg" alt="AKKAIYN" className="h-[34px] w-[34px] rounded-[10px]" />
          <div>
            <div className="text-[15px] font-extrabold tracking-[0.06em] text-[#eceef4]">
              AKKAIYN AI
            </div>
            <div className="text-[11px] text-[#8b91a1]">Личный ассистент</div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setSidebarOpen(false)}
          className="rounded-[10px] p-1.5 text-[#8b91a1] hover:bg-[#191d29] hover:text-[#eceef4] md:hidden"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <button
        type="button"
        onClick={handleNewChat}
        className="mb-3 flex w-full items-center justify-center gap-2 rounded-[12px] bg-[linear-gradient(135deg,#8fb6ff_0%,#b49cff_100%)] px-4 py-2.5 text-[14px] font-bold text-[#0a0d18] transition hover:brightness-105"
      >
        <Plus className="h-4 w-4" />
        Новый чат
      </button>

      {/* Chats list */}
      <div className="flex-1 space-y-1 overflow-y-auto pr-1">
        {chats.map((c) => {
          const active = c.id === activeChatId;
          return (
            <div
              key={c.id}
              className={`group flex items-center gap-1.5 rounded-[12px] px-2.5 py-2 text-[13.5px] transition ${
                active
                  ? "border border-[#2a2f3c] bg-[#191d29] text-[#eceef4]"
                  : "border border-transparent text-[#8b91a1] hover:bg-[#13161f] hover:text-[#eceef4]"
              }`}
            >
              <MessageSquare className="h-4 w-4 shrink-0 opacity-70" />
              {editingChatId === c.id ? (
                <input
                  type="text"
                  autoFocus
                  value={editingTitle}
                  onChange={(e) => setEditingTitle(e.target.value)}
                  onBlur={() => void handleRenameChat(c.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleRenameChat(c.id);
                    if (e.key === "Escape") setEditingChatId(null);
                  }}
                  className="min-w-0 flex-1 rounded-md border border-[#4b5f8c] bg-[#0f1219] px-1.5 py-0.5 text-xs text-[#eceef4] outline-none"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    void loadChatMessages(c.id);
                    setSidebarOpen(false);
                  }}
                  className="min-w-0 flex-1 truncate text-left font-medium"
                >
                  {c.title}
                </button>
              )}

              <div className="flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                <button
                  type="button"
                  onClick={() => {
                    setEditingChatId(c.id);
                    setEditingTitle(c.title);
                  }}
                  className="rounded p-1 hover:bg-[#20242f] hover:text-[#eceef4]"
                  title="Переименовать"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteChat(c.id)}
                  className="rounded p-1 hover:bg-[#20242f] hover:text-[#f0656a]"
                  title="Удалить"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* User Footer */}
      <div className="mt-3 space-y-2 border-t border-[#20242f] pt-3">
        <div className="rounded-[12px] border border-[#20242f] bg-[#13161f] px-3 py-2.5">
          <div className="flex items-center justify-between">
            <span className="font-bold text-[#eceef4]">{user.login}</span>
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[#8fb6ff]">
              {user.role === "owner" ? "Владелец" : "Пользователь"}
            </span>
          </div>
          <div className="mt-1 text-[12px] text-[#8b91a1]">
            Запросы сегодня:{" "}
            <span className="font-mono text-[#eceef4]">
              {user.used_today} / {user.daily_limit > 0 ? user.daily_limit : "∞"}
            </span>
          </div>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void openCabinet("memory")}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-[12px] border border-[#2a2f3c] bg-[#191d29] px-3 py-2 text-[13px] font-semibold text-[#eceef4] transition hover:brightness-110"
          >
            <Settings className="h-4 w-4 text-[#8fb6ff]" />
            Кабинет
          </button>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="inline-flex items-center justify-center rounded-[12px] border border-[#2a2f3c] bg-[#191d29] px-3 py-2 text-[#8b91a1] transition hover:text-[#f0656a]"
            title="Выйти"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );

  // ---------------------------------------------------------------- Main App
  return (
    <div className="flex h-full w-full overflow-hidden bg-[#08090d] text-[#eceef4]">
      {/* Desktop Sidebar */}
      <aside className="hidden w-[284px] shrink-0 border-r border-[#20242f] md:block">
        {sidebarBody}
      </aside>

      {/* Mobile Sidebar */}
      {sidebarOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div className="w-[284px] max-w-[85vw] border-r border-[#20242f]">{sidebarBody}</div>
          <button
            type="button"
            aria-label="Закрыть меню"
            onClick={() => setSidebarOpen(false)}
            className="flex-1 bg-black/60"
          />
        </div>
      )}

      {/* Main Chat Area */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Topbar */}
        <header className="flex items-center justify-between gap-3 border-b border-[#20242f] bg-[#0d0f15]/90 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              className="rounded-[10px] p-1.5 text-[#8b91a1] hover:bg-[#191d29] hover:text-[#eceef4] md:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>
            <h1 className="truncate text-[15px] font-bold text-[#eceef4]">
              {activeChat?.title || "Новый чат"}
            </h1>
          </div>

          <div className="flex items-center gap-2.5 text-[12.5px]">
            <button
              type="button"
              onClick={() => void openCabinet("agent")}
              className={`inline-flex items-center gap-1.5 rounded-[10px] border px-2.5 py-1 font-medium transition ${
                agentOnline
                  ? "border-[#3ecf8e]/40 bg-[#3ecf8e]/10 text-[#3ecf8e]"
                  : "border-[#2a2f3c] bg-[#13161f] text-[#8b91a1] hover:text-[#eceef4]"
              }`}
            >
              <Monitor className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {agentOnline ? `ПК: ${agentHost || "онлайн"}` : "ПК офлайн"}
              </span>
            </button>
          </div>
        </header>

        {/* Uploaded Documents Bar */}
        {docs.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-[#20242f] bg-[#0f1219] px-4 py-2 text-xs">
            <span className="font-semibold text-[#8b91a1]">Документы:</span>
            {docs.map((name) => (
              <span
                key={name}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#2a2f3c] bg-[#191d29] px-2.5 py-1 text-[#eceef4]"
              >
                <FileText className="h-3.5 w-3.5 text-[#8fb6ff]" />
                {name}
                <button
                  type="button"
                  onClick={() => void handleDeleteDoc(name)}
                  className="text-[#8b91a1] hover:text-[#f0656a]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Error Alert */}
        {errorBanner && (
          <div className="mx-auto mt-3 flex w-full max-w-[820px] items-center justify-between gap-2 rounded-xl border border-[#f0656a]/40 bg-[#f0656a]/10 px-4 py-2 text-xs text-[#f0656a]">
            <span className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              {errorBanner}
            </span>
            <button type="button" onClick={() => setErrorBanner("")}>
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Messages */}
        <div className="flex-1 overflow-y-auto px-4 py-6">
          <div className="mx-auto flex max-w-[820px] flex-col gap-4">
            {messages.length === 0 && !busy && (
              <div className="my-10 flex flex-col items-center text-center">
                <img src="/icon.svg" alt="AKKAIYN" className="mb-4 h-14 w-14 rounded-2xl" />
                <h2 className="mb-1 text-lg font-bold text-[#eceef4]">Чем помочь?</h2>
                <p className="mb-6 max-w-md text-sm text-[#8b91a1]">
                  Загрузите PDF/DOCX документ, прикрепите скриншот или задайте вопрос — AKKAIYN AI поможет с поиском, текстами, кодом и задачами на ПК.
                </p>
                <div className="flex flex-wrap justify-center gap-2">
                  {[
                    "Найди свежие новости по ИИ и кратко перескажи",
                    "Объясни сложную тему простыми словами",
                    "Помоги отредактировать текст и исправить ошибки",
                  ].map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => sendMessage(prompt)}
                      className="rounded-xl border border-[#2a2f3c] bg-[#13161f] px-3.5 py-2 text-xs font-medium text-[#eceef4] transition hover:border-[#8fb6ff]/50 hover:bg-[#191d29]"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((m) => (
              <div
                key={m.id}
                className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}
              >
                <div
                  className={
                    m.role === "user"
                      ? "max-w-[85%] rounded-[18px] border border-[#2a2f3c] bg-[#191d29] px-4 py-3 text-[15px] text-[#eceef4]"
                      : "w-full rounded-[18px] border border-[#20242f] bg-[#13161f] px-4 py-3.5 text-[#eceef4]"
                  }
                >
                  {m.images && m.images.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-2">
                      {m.images.map((b64, i) => (
                        <img
                          key={i}
                          src={`data:image/jpeg;base64,${b64}`}
                          alt="Фото"
                          className="h-24 w-24 rounded-xl border border-[#2a2f3c] object-cover"
                        />
                      ))}
                    </div>
                  )}

                  {m.steps && m.steps.length > 0 && (
                    <div className="mb-3 space-y-1.5 border-b border-[#20242f] pb-2.5 text-xs text-[#8b91a1]">
                      {m.steps.map((st) => (
                        <div key={st.id} className="flex items-center gap-2">
                          {st.status === "done" ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#3ecf8e]" />
                          ) : st.status === "error" ? (
                            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#f0656a]" />
                          ) : (
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#8fb6ff]" />
                          )}
                          <span className="font-mono text-[#8fb6ff]">{st.tool}</span>
                          <span className="truncate">{st.detail}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {m.role === "assistant" ? (
                    <MarkdownMessage text={m.text} />
                  ) : (
                    <div className="whitespace-pre-wrap leading-relaxed">{m.text}</div>
                  )}
                </div>
              </div>
            ))}

            {busy && (
              <div className="w-full rounded-[18px] border border-[#2a2f3c] bg-[#13161f] px-4 py-3.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#8fb6ff]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  AKKAIYN AI думает...
                </div>
                {liveSteps.length > 0 && (
                  <div className="mt-2.5 space-y-1.5 border-t border-[#20242f] pt-2.5 text-xs text-[#8b91a1]">
                    {liveSteps.map((st) => (
                      <div key={st.id} className="flex items-center gap-2">
                        {st.status === "done" ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#3ecf8e]" />
                        ) : st.status === "error" ? (
                          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#f0656a]" />
                        ) : (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#8fb6ff]" />
                        )}
                        <span className="font-mono text-[#8fb6ff]">{st.tool}</span>
                        <span className="truncate">{st.detail}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div ref={endRef} />
          </div>
        </div>

        {/* Composer */}
        <div className="border-t border-[#20242f] bg-[#0d0f15] px-4 py-3">
          <div className="mx-auto max-w-[820px]">
            {attachedImages.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2">
                {attachedImages.map((b64, i) => (
                  <div key={i} className="relative">
                    <img
                      src={`data:image/jpeg;base64,${b64}`}
                      alt="Фото"
                      className="h-14 w-14 rounded-xl border border-[#2a2f3c] object-cover"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setAttachedImages((prev) => prev.filter((_, idx) => idx !== i))
                      }
                      className="absolute -right-1.5 -top-1.5 rounded-full bg-[#191d29] p-0.5 text-[#eceef4] ring-1 ring-[#2a2f3c]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-end gap-2 rounded-[16px] border border-[#20242f] bg-[#0f1219] p-2 focus-within:border-[#4b5f8c]">
              <input
                ref={docInputRef}
                type="file"
                accept=".pdf,.docx,.txt,.md,.csv,.json,.py,.ts,.js,.html,.log"
                onChange={handleUploadDoc}
                className="hidden"
              />
              <input
                ref={imgInputRef}
                type="file"
                accept="image/*"
                multiple
                onChange={handleAttachImages}
                className="hidden"
              />

              <button
                type="button"
                onClick={() => docInputRef.current?.click()}
                className="rounded-[10px] p-2 text-[#8b91a1] transition hover:bg-[#191d29] hover:text-[#eceef4]"
                title="Загрузить документ (PDF, DOCX, TXT)"
              >
                <FileUp className="h-5 w-5" />
              </button>
              <button
                type="button"
                onClick={() => imgInputRef.current?.click()}
                className="rounded-[10px] p-2 text-[#8b91a1] transition hover:bg-[#191d29] hover:text-[#eceef4]"
                title="Прикрепить фото"
              >
                <ImagePlus className="h-5 w-5" />
              </button>
              <button
                type="button"
                onClick={toggleVoice}
                className={`rounded-[10px] p-2 transition ${
                  listening
                    ? "bg-[#f0656a]/20 text-[#f0656a]"
                    : "text-[#8b91a1] hover:bg-[#191d29] hover:text-[#eceef4]"
                }`}
                title="Голосовой ввод"
              >
                {listening ? <MicOff className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
              </button>

              <textarea
                rows={1}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    sendMessage();
                  }
                }}
                placeholder="Напиши сообщение..."
                className="max-h-36 min-h-[38px] flex-1 resize-none bg-transparent py-1.5 text-[15px] text-[#eceef4] placeholder-[#5d6372] outline-none"
              />

              {busy ? (
                <button
                  type="button"
                  onClick={() => wsRef.current?.send(JSON.stringify({ type: "stop" }))}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[11px] bg-[#f0656a] px-3.5 text-xs font-bold text-white"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                  Стоп
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => sendMessage()}
                  disabled={!inputText.trim() && attachedImages.length === 0}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[11px] bg-[linear-gradient(135deg,#8fb6ff_0%,#b49cff_100%)] px-3.5 text-xs font-bold text-[#0a0d18] transition hover:brightness-105 disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" />
                  Отправить
                </button>
              )}
            </div>
          </div>
        </div>
      </main>

      {/* Cabinet Modal */}
      {cabinetOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-[24px] border border-[#2a2f3c] bg-[#13161f] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#20242f] px-5 py-4">
              <h2 className="text-base font-bold text-[#eceef4]">Кабинет и настройки</h2>
              <button
                type="button"
                onClick={() => setCabinetOpen(false)}
                className="rounded-lg p-1.5 text-[#8b91a1] hover:bg-[#191d29] hover:text-[#eceef4]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex flex-wrap gap-1 border-b border-[#20242f] bg-[#0f1219] px-4 py-2 text-xs font-semibold">
              {[
                { id: "memory", label: "Память" },
                { id: "skills", label: "Навыки и плагины" },
                { id: "mcp", label: "MCP" },
                { id: "agent", label: "ПК-агент и пароль" },
                ...(user.role === "owner" ? [{ id: "owner", label: "Владелец" }] : []),
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setCabinetTab(t.id as typeof cabinetTab)}
                  className={`rounded-[10px] px-3 py-1.5 transition ${
                    cabinetTab === t.id
                      ? "bg-[#191d29] text-[#eceef4] ring-1 ring-[#2a2f3c]"
                      : "text-[#8b91a1] hover:text-[#eceef4]"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5 text-sm">
              {/* Memory tab */}
              {cabinetTab === "memory" && (
                <div className="space-y-4">
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!memInput.trim()) return;
                      const list = await apiJson<MemoryItem[]>("/api/memory", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ text: memInput }),
                      }).catch((err) => {
                        setErrorBanner((err as Error).message);
                        return null;
                      });
                      if (list) {
                        setMemory(list);
                        setMemInput("");
                      }
                    }}
                    className="flex gap-2"
                  >
                    <input
                      type="text"
                      value={memInput}
                      onChange={(e) => setMemInput(e.target.value)}
                      placeholder="Например: Отвечай коротко и на русском..."
                      className="flex-1 rounded-[12px] border border-[#20242f] bg-[#0f1219] px-3 py-2 text-sm text-[#eceef4] outline-none focus:border-[#4b5f8c]"
                    />
                    <button
                      type="submit"
                      className="rounded-[12px] bg-[linear-gradient(135deg,#8fb6ff_0%,#b49cff_100%)] px-4 py-2 text-xs font-bold text-[#0a0d18]"
                    >
                      Добавить
                    </button>
                  </form>

                  <div className="space-y-2">
                    {memory.length === 0 ? (
                      <p className="text-xs text-[#8b91a1]">Память пока пуста.</p>
                    ) : (
                      memory.map((m) => (
                        <div
                          key={m.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-[#20242f] bg-[#0f1219] px-3 py-2 text-xs"
                        >
                          <span>{m.text}</span>
                          <button
                            type="button"
                            onClick={async () => {
                              const list = await apiJson<MemoryItem[]>(`/api/memory/${m.id}`, {
                                method: "DELETE",
                              });
                              setMemory(list);
                            }}
                            className="text-[#8b91a1] hover:text-[#f0656a]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {/* Skills & Plugins tab */}
              {cabinetTab === "skills" && (
                <div className="space-y-5">
                  <div>
                    <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-[#8b91a1]">
                      Каталог плагинов
                    </h3>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {catalog.map((cat) => {
                        const installed = plugins.find(
                          (p) => p.name.toLowerCase() === cat.name.toLowerCase()
                        );
                        return (
                          <div
                            key={cat.id}
                            className="flex flex-col justify-between rounded-xl border border-[#20242f] bg-[#0f1219] p-3"
                          >
                            <div>
                              <div className="font-bold text-[#eceef4]">{cat.name}</div>
                              <div className="mt-1 text-xs text-[#8b91a1]">{cat.description}</div>
                            </div>
                            <div className="mt-3">
                              {installed ? (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const d = await apiJson<{ plugins: PluginItem[]; skills: SkillItem[] }>(
                                      `/api/plugins/${installed.id}`,
                                      { method: "DELETE" }
                                    );
                                    setPlugins(d.plugins);
                                    setSkills(d.skills);
                                  }}
                                  className="rounded-lg border border-[#f0656a]/40 px-2.5 py-1 text-xs text-[#f0656a]"
                                >
                                  Удалить плагин
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const d = await apiJson<{ plugins: PluginItem[]; skills: SkillItem[] }>(
                                      `/api/catalog/${cat.id}/install`,
                                      { method: "POST" }
                                    );
                                    setPlugins(d.plugins);
                                    setSkills(d.skills);
                                  }}
                                  className="rounded-lg bg-[#191d29] px-2.5 py-1 text-xs font-semibold text-[#8fb6ff] ring-1 ring-[#2a2f3c]"
                                >
                                  Установить ({cat.skills.length})
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const list = await apiJson<SkillItem[]>("/api/skills", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          name: skillName,
                          description: skillDesc,
                          body: skillBody,
                        }),
                      }).catch((err) => {
                        setErrorBanner((err as Error).message);
                        return null;
                      });
                      if (list) {
                        setSkills(list);
                        setSkillName("");
                        setSkillDesc("");
                        setSkillBody("");
                      }
                    }}
                    className="space-y-2 rounded-xl border border-[#20242f] bg-[#0f1219] p-3"
                  >
                    <div className="text-xs font-bold text-[#eceef4]">Создать свой навык</div>
                    <input
                      type="text"
                      value={skillName}
                      onChange={(e) => setSkillName(e.target.value)}
                      placeholder="Название навыка"
                      className="w-full rounded-lg border border-[#20242f] bg-[#08090d] px-3 py-1.5 text-xs text-[#eceef4]"
                    />
                    <input
                      type="text"
                      value={skillDesc}
                      onChange={(e) => setSkillDesc(e.target.value)}
                      placeholder="Когда использовать"
                      className="w-full rounded-lg border border-[#20242f] bg-[#08090d] px-3 py-1.5 text-xs text-[#eceef4]"
                    />
                    <textarea
                      rows={2}
                      value={skillBody}
                      onChange={(e) => setSkillBody(e.target.value)}
                      placeholder="Подробная инструкция для ИИ..."
                      className="w-full rounded-lg border border-[#20242f] bg-[#08090d] px-3 py-1.5 text-xs text-[#eceef4]"
                    />
                    <button
                      type="submit"
                      className="rounded-lg bg-[linear-gradient(135deg,#8fb6ff_0%,#b49cff_100%)] px-3 py-1.5 text-xs font-bold text-[#0a0d18]"
                    >
                      Сохранить навык
                    </button>
                  </form>

                  <div className="space-y-2">
                    {skills.map((s) => (
                      <div
                        key={s.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-[#20242f] bg-[#0f1219] px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-bold text-[#eceef4]">{s.name}</div>
                          <div className="truncate text-[#8b91a1]">{s.description}</div>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            const list = await apiJson<SkillItem[]>(`/api/skills/${s.id}`, {
                              method: "PATCH",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ enabled: !s.enabled }),
                            });
                            setSkills(list);
                          }}
                          className={`rounded-lg px-2 py-1 ${
                            s.enabled ? "text-[#3ecf8e]" : "text-[#8b91a1]"
                          }`}
                        >
                          {s.enabled ? "Вкл" : "Выкл"}
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            const list = await apiJson<SkillItem[]>(`/api/skills/${s.id}`, {
                              method: "DELETE",
                            });
                            setSkills(list);
                          }}
                          className="text-[#8b91a1] hover:text-[#f0656a]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* MCP tab */}
              {cabinetTab === "mcp" && (
                <div className="space-y-4">
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const list = await apiJson<McpItem[]>("/api/mcp", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          name: mcpName,
                          url: mcpUrl,
                          confirm: mcpConfirm,
                        }),
                      }).catch((err) => {
                        setErrorBanner((err as Error).message);
                        return null;
                      });
                      if (list) {
                        setMcpList(list);
                        setMcpName("");
                        setMcpUrl("");
                      }
                    }}
                    className="space-y-2 rounded-xl border border-[#20242f] bg-[#0f1219] p-3"
                  >
                    <div className="text-xs font-bold text-[#eceef4]">Подключить MCP-сервер</div>
                    <input
                      type="text"
                      value={mcpName}
                      onChange={(e) => setMcpName(e.target.value)}
                      placeholder="Название (например, Notion)"
                      className="w-full rounded-lg border border-[#20242f] bg-[#08090d] px-3 py-1.5 text-xs text-[#eceef4]"
                    />
                    <input
                      type="text"
                      value={mcpUrl}
                      onChange={(e) => setMcpUrl(e.target.value)}
                      placeholder="https://..."
                      className="w-full rounded-lg border border-[#20242f] bg-[#08090d] px-3 py-1.5 font-mono text-xs text-[#eceef4]"
                    />
                    <label className="flex items-center gap-2 text-xs text-[#8b91a1]">
                      <input
                        type="checkbox"
                        checked={mcpConfirm}
                        onChange={(e) => setMcpConfirm(e.target.checked)}
                      />
                      Спрашивать подтверждение перед вызовом
                    </label>
                    <button
                      type="submit"
                      className="rounded-lg bg-[linear-gradient(135deg,#8fb6ff_0%,#b49cff_100%)] px-3 py-1.5 text-xs font-bold text-[#0a0d18]"
                    >
                      Подключить
                    </button>
                  </form>

                  <div className="space-y-2">
                    {mcpList.map((m) => (
                      <div
                        key={m.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-[#20242f] bg-[#0f1219] px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-bold text-[#eceef4]">{m.name}</div>
                          <div className="truncate font-mono text-[11px] text-[#8b91a1]">
                            {m.url} · {m.status || "Ожидание"}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            const list = await apiJson<McpItem[]>(`/api/mcp/${m.id}/refresh`, {
                              method: "POST",
                            });
                            setMcpList(list);
                          }}
                          className="rounded p-1 text-[#8fb6ff] hover:bg-[#191d29]"
                          title="Обновить инструменты"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            const list = await apiJson<McpItem[]>(`/api/mcp/${m.id}`, {
                              method: "DELETE",
                            });
                            setMcpList(list);
                          }}
                          className="rounded p-1 text-[#8b91a1] hover:text-[#f0656a]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* PC Agent & Password tab */}
              {cabinetTab === "agent" && (
                <div className="space-y-4">
                  <div className="rounded-xl border border-[#20242f] bg-[#0f1219] p-3.5">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-xs font-bold text-[#eceef4]">Ключ ПК-агента</span>
                      <span className={agentOnline ? "text-xs text-[#3ecf8e]" : "text-xs text-[#8b91a1]"}>
                        {agentOnline ? `Онлайн (${agentHost})` : "Офлайн"}
                      </span>
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <code className="flex-1 truncate rounded-lg border border-[#20242f] bg-[#08090d] px-2.5 py-1.5 font-mono text-xs text-[#8fb6ff]">
                        {user.agent_key}
                      </code>
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard.writeText(user.agent_key).catch(() => {});
                          setKeyCopied(true);
                          setTimeout(() => setKeyCopied(false), 1500);
                        }}
                        className="rounded-lg border border-[#2a2f3c] bg-[#191d29] px-2.5 py-1.5 text-xs"
                      >
                        {keyCopied ? <Check className="h-4 w-4 text-[#3ecf8e]" /> : <Copy className="h-4 w-4" />}
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          const d = await apiJson<{ agent_key: string }>("/api/me/agent-key", {
                            method: "POST",
                          });
                          setUser({ ...user, agent_key: d.agent_key });
                        }}
                        className="rounded-lg border border-[#2a2f3c] bg-[#191d29] px-2.5 py-1.5 text-xs"
                        title="Перевыпустить ключ"
                      >
                        <KeyRound className="h-4 w-4" />
                      </button>
                    </div>
                    <label className="mt-3 flex items-center gap-2 text-xs text-[#8b91a1]">
                      <input
                        type="checkbox"
                        checked={user.auto_approve}
                        onChange={async (e) => {
                          const val = e.target.checked;
                          await apiJson("/api/me/auto-approve", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ value: val }),
                          });
                          setUser({ ...user, auto_approve: val });
                        }}
                      />
                      Выполнять действия на ПК без подтверждения
                    </label>
                  </div>

                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (newPassword.length < 4) return;
                      await apiJson("/api/me/password", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ password: newPassword }),
                      });
                      setNewPassword("");
                    }}
                    className="flex gap-2 rounded-xl border border-[#20242f] bg-[#0f1219] p-3"
                  >
                    <input
                      type="password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="Новый пароль (от 4 символов)"
                      className="flex-1 rounded-lg border border-[#20242f] bg-[#08090d] px-3 py-1.5 text-xs text-[#eceef4]"
                    />
                    <button
                      type="submit"
                      className="rounded-lg border border-[#2a2f3c] bg-[#191d29] px-3 py-1.5 text-xs font-semibold"
                    >
                      Сменить пароль
                    </button>
                  </form>
                </div>
              )}

              {/* Owner tab */}
              {cabinetTab === "owner" && user.role === "owner" && (
                <div className="space-y-4">
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const d = await apiJson<{ invites: InviteRow[] }>("/api/owner/invites", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ note: inviteNote }),
                      });
                      setInvites(d.invites);
                      setInviteNote("");
                    }}
                    className="flex gap-2"
                  >
                    <input
                      type="text"
                      value={inviteNote}
                      onChange={(e) => setInviteNote(e.target.value)}
                      placeholder="Заметка для инвайта (необязательно)"
                      className="flex-1 rounded-lg border border-[#20242f] bg-[#0f1219] px-3 py-1.5 text-xs text-[#eceef4]"
                    />
                    <button
                      type="submit"
                      className="rounded-lg bg-[linear-gradient(135deg,#8fb6ff_0%,#b49cff_100%)] px-3 py-1.5 text-xs font-bold text-[#0a0d18]"
                    >
                      Создать инвайт
                    </button>
                  </form>

                  <div className="space-y-1.5">
                    {invites.map((inv) => (
                      <div
                        key={inv.code}
                        className="flex items-center justify-between rounded-xl border border-[#20242f] bg-[#0f1219] px-3 py-2 text-xs"
                      >
                        <div>
                          <span className="font-mono font-bold text-[#8fb6ff]">{inv.code}</span>{" "}
                          <span className="text-[#8b91a1]">
                            {inv.used_by ? `использован: ${inv.used_by}` : inv.note || "свободен"}
                          </span>
                        </div>
                        {!inv.used_by && (
                          <button
                            type="button"
                            onClick={async () => {
                              const d = await apiJson<{ invites: InviteRow[] }>(
                                `/api/owner/invites/${encodeURIComponent(inv.code)}`,
                                { method: "DELETE" }
                              );
                              setInvites(d.invites);
                            }}
                            className="text-[#8b91a1] hover:text-[#f0656a]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>

                  <div className="space-y-1.5 border-t border-[#20242f] pt-3">
                    <div className="text-xs font-bold text-[#8b91a1]">Пользователи</div>
                    {ownerUsers.map((ou) => (
                      <div
                        key={ou.id}
                        className="flex items-center justify-between rounded-xl border border-[#20242f] bg-[#0f1219] px-3 py-2 text-xs"
                      >
                        <div>
                          <span className="font-bold text-[#eceef4]">{ou.login}</span> ·{" "}
                          <span className="text-[#8b91a1]">
                            {ou.used_today}/{ou.daily_limit || "∞"}
                          </span>
                        </div>
                        {ou.id !== user.id && (
                          <button
                            type="button"
                            onClick={async () => {
                              const d = await apiJson<{ users: OwnerUserRow[] }>(
                                `/api/owner/users/${ou.id}`,
                                {
                                  method: "PATCH",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ blocked: !ou.blocked }),
                                }
                              );
                              setOwnerUsers(d.users);
                            }}
                            className={ou.blocked ? "text-[#3ecf8e]" : "text-[#f0656a]"}
                          >
                            {ou.blocked ? "Разблокировать" : "Заблокировать"}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        request={confirmReq}
        onReply={(approved) => {
          if (confirmReq) {
            wsRef.current?.send(
              JSON.stringify({ type: "confirm_reply", id: confirmReq.id, approved })
            );
          }
          setConfirmReq(null);
        }}
      />
    </div>
  );
}
