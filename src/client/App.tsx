import "./App.css";

import jsPDF from "jspdf";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import AuthScreen, { type AuthUser } from "./AuthScreen";

type Role = "user" | "model";

type Message = {
  id: string;
  role: Role;
  text: string;
};

type ReadyResponse = {
  canChat: boolean;
};

type ChatThread = {
  id: string;
  title: string;
  updatedAt: string;
  messages: Message[];
};

type LegacySavedSession = {
  id: string;
  title: string;
  savedAt: string;
  messages: Message[];
};

const WELCOME_TEXT =
  "Hi — I’m BLOOM Meta Coach. What are you working on or thinking through today?";

const CHATS_STORAGE_KEY = "meta-coach-recent-chats-v1";
const ACTIVE_CHAT_KEY = "meta-coach-active-chat-v1";
const LEGACY_SESSIONS_KEY = "meta-coach-sessions-v1";
const AUTH_STORAGE_KEY = "meta-coach-auth-user-v1";

function authHeaders(user: AuthUser): HeadersInit {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${user.sessionToken}`,
  };
}

function loadStoredAuthUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AuthUser>;
    if (
      typeof parsed.id !== "string" ||
      typeof parsed.email !== "string" ||
      typeof parsed.name !== "string" ||
      typeof parsed.sessionToken !== "string"
    ) {
      return null;
    }
    return {
      id: parsed.id,
      email: parsed.email,
      name: parsed.name,
      sessionToken: parsed.sessionToken,
      createdAt:
        typeof parsed.createdAt === "string"
          ? parsed.createdAt
          : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function emptyWelcomeThread(): ChatThread {
  const tid = id();
  return {
    id: tid,
    title: "New chat",
    updatedAt: new Date().toISOString(),
    messages: newWelcomeMessages(),
  };
}

function activeChatStorageKey(userId: string): string {
  return `${ACTIVE_CHAT_KEY}:${userId}`;
}

function id() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function newWelcomeMessages(): Message[] {
  return [{ id: id(), role: "model", text: WELCOME_TEXT }];
}

function chatTitleFromMessages(messages: Message[]): string {
  const first = messages.find((m) => m.role === "user");
  if (!first) return "New chat";
  const line = first.text.replace(/\s+/g, " ").trim();
  if (!line) return "New chat";
  return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}

function parseChatThreads(raw: string): ChatThread[] | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const valid = parsed.filter(
      (t): t is ChatThread =>
        typeof t === "object" &&
        t !== null &&
        typeof (t as ChatThread).id === "string" &&
        Array.isArray((t as ChatThread).messages),
    );
    return valid.length ? valid : null;
  } catch {
    return null;
  }
}

function migrateLegacySessions(): ChatThread[] | null {
  const raw = localStorage.getItem(LEGACY_SESSIONS_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as LegacySavedSession[];
    if (!Array.isArray(parsed)) return null;
    const threads: ChatThread[] = parsed
      .filter((s) => Array.isArray(s.messages))
      .map((s) => ({
        id: s.id,
        title: s.title || "Chat",
        updatedAt: s.savedAt || new Date().toISOString(),
        messages: s.messages,
      }));
    return threads.length ? threads : null;
  } catch {
    return null;
  }
}

let initialChatsCache: { threads: ChatThread[]; activeChatId: string } | null =
  null;

function loadInitialChatsState(): { threads: ChatThread[]; activeChatId: string } {
  if (initialChatsCache) return initialChatsCache;

  const welcome = newWelcomeMessages();
  const now = new Date().toISOString();

  try {
    const raw = localStorage.getItem(CHATS_STORAGE_KEY);
    if (raw) {
      const threads = parseChatThreads(raw);
      if (threads?.length) {
        const storedActive = localStorage.getItem(ACTIVE_CHAT_KEY);
        const active =
          storedActive && threads.some((t) => t.id === storedActive)
            ? storedActive
            : threads[0]!.id;
        initialChatsCache = { threads, activeChatId: active };
        return initialChatsCache;
      }
    }
  } catch {
    /* ignore */
  }

  const migrated = migrateLegacySessions();
  if (migrated?.length) {
    localStorage.setItem(CHATS_STORAGE_KEY, JSON.stringify(migrated));
    initialChatsCache = {
      threads: migrated,
      activeChatId: migrated[0]!.id,
    };
    return initialChatsCache;
  }

  const tid = id();
  initialChatsCache = {
    threads: [
      {
        id: tid,
        title: "New chat",
        updatedAt: now,
        messages: welcome,
      },
    ],
    activeChatId: tid,
  };
  return initialChatsCache;
}

function cleanCoachText(text: string): string {
  return text
    .replace(/\*\*/g, "")
    .replace(/(?<=\s)\*(?=\S)|(?<=\S)\*(?=\s)/g, "")
    .trim();
}

function formatCoachText(text: string): string {
  return cleanCoachText(text.replace(/\[pdf\.[^\]]+\]/gi, ""));
}

function getSpeechRecognitionCtor(): (new () => any) | null {
  const w = window as unknown as {
    SpeechRecognition?: new () => any;
    webkitSpeechRecognition?: new () => any;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function MicIcon() {
  return (
    <svg
      className="composer-mic-icon"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
    >
      <path
        d="M12 14a3 3 0 0 0 3-3V5a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="M19 10v1a7 7 0 0 1-14 0v-1M12 19v3M8 22h8"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg
      className="sidebar-search-icon"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
    >
      <path
        d="M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12Z"
        stroke="currentColor"
        strokeWidth="1.75"
      />
      <path
        d="m16 16 3.5 3.5"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  );
}

function DeleteIcon() {
  return (
    <svg
      className="sidebar-delete-icon"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
    >
      <path
        d="M9 7h6m-7 3v7m4-7v7m4-7v7M6 7h12m-1 0-.7 11.1a2 2 0 0 1-2 1.9H9.7a2 2 0 0 1-2-1.9L7 7m2-2h6a1 1 0 0 1 1 1v1H8V6a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function App() {
  const [authUser, setAuthUser] = useState<AuthUser | null>(() =>
    loadStoredAuthUser(),
  );
  const [appRoute, setAppRoute] = useState<string>(() =>
    window.location.pathname || "/",
  );
  const [bootThread] = useState(() => emptyWelcomeThread());
  const [threads, setThreads] = useState<ChatThread[]>([bootThread]);
  const [activeChatId, setActiveChatId] = useState(bootThread.id);
  const [chatsReady, setChatsReady] = useState(false);
  const skipChatSyncRef = useRef(true);
  const [chatSearch, setChatSearch] = useState("");
  const [input, setInput] = useState("");
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState<ReadyResponse | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const v = localStorage.getItem("meta.sidebarWidth");
      return v ? Number(v) : 272; // default ~17rem
    } catch {
      return 272;
    }
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("meta.sidebarCollapsed") === "1";
    } catch {
      return false;
    }
  });
  const [isMobileView, setIsMobileView] = useState<boolean>(() =>
    window.matchMedia("(max-width: 768px)").matches,
  );
  const isResizingRef = useRef(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const recognitionRef = useRef<any | null>(null);
  const dictationBaseRef = useRef("");
  const [listening, setListening] = useState(false);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [speechCaps, setSpeechCaps] = useState({ stt: false, tts: false });
  const [preferredVoice, setPreferredVoice] =
    useState<SpeechSynthesisVoice | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const starterPrompts = [
    "Help me decide between two options",
    "Break this big goal into weekly steps",
    "Challenge my assumptions on this plan",
    "Use the WFO process for discovery, planning and resourcing"
  ];

  const activeThread = threads.find((t) => t.id === activeChatId);
  const messages = activeThread?.messages ?? [];
  const lastUserMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === "user") return messages[i]!.id;
    }
    return null;
  }, [messages]);

  const sortedThreads = useMemo(
    () =>
      [...threads].sort(
        (a, b) =>
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      ),
    [threads],
  );
  const filteredThreads = useMemo(() => {
    const query = chatSearch.trim().toLowerCase();
    if (!query) return sortedThreads;
    return sortedThreads.filter((t) => {
      if (t.title.toLowerCase().includes(query)) return true;
      return t.messages.some((m) => m.text.toLowerCase().includes(query));
    });
  }, [chatSearch, sortedThreads]);

  useEffect(() => {
    if (!authUser || !chatsReady) return;
    if (skipChatSyncRef.current) {
      skipChatSyncRef.current = false;
      return;
    }

    try {
      localStorage.setItem(activeChatStorageKey(authUser.id), activeChatId);
    } catch {
      /* ignore */
    }

    const timer = window.setTimeout(() => {
      void Promise.all(
        threads.map((chat) =>
          fetch(`/api/chats/${encodeURIComponent(chat.id)}`, {
            method: "PUT",
            headers: authHeaders(authUser),
            body: JSON.stringify({ chat }),
          }),
        ),
      ).catch((err) => {
        console.warn("[meta-coach] chat sync failed:", err);
      });
    }, 450);

    return () => window.clearTimeout(timer);
  }, [threads, activeChatId, authUser, chatsReady]);

  const loadReady = useCallback(async () => {
    try {
      const res = await fetch("/api/ready");
      const data = (await res.json()) as ReadyResponse;
      setReady(data);
    } catch {
      setReady(null);
    }
  }, []);

  useEffect(() => {
    void loadReady();
  }, [loadReady]);

  useEffect(() => {
    if (!authUser) {
      setChatsReady(false);
      return;
    }

    let cancelled = false;
    setChatsReady(false);

    void (async () => {
      try {
        const res = await fetch("/api/chats", {
          headers: authHeaders(authUser),
        });
        const data = (await res.json()) as {
          chats?: ChatThread[];
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error || `Failed to load chats (${res.status})`);
        }

        let next = Array.isArray(data.chats) ? data.chats : [];
        if (next.length === 0) {
          const welcome = emptyWelcomeThread();
          const saveRes = await fetch(
            `/api/chats/${encodeURIComponent(welcome.id)}`,
            {
              method: "PUT",
              headers: authHeaders(authUser),
              body: JSON.stringify({ chat: welcome }),
            },
          );
          if (!saveRes.ok) {
            const saveData = (await saveRes.json()) as { error?: string };
            throw new Error(
              saveData.error || `Failed to create first chat (${saveRes.status})`,
            );
          }
          next = [welcome];
        }

        if (cancelled) return;

        let storedActive: string | null = null;
        try {
          storedActive = localStorage.getItem(
            activeChatStorageKey(authUser.id),
          );
        } catch {
          /* ignore */
        }

        skipChatSyncRef.current = true;
        setThreads(next);
        setActiveChatId(
          storedActive && next.some((t) => t.id === storedActive)
            ? storedActive
            : next[0]!.id,
        );
        setChatsReady(true);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        console.error(err);
        const welcome = emptyWelcomeThread();
        skipChatSyncRef.current = true;
        setThreads([welcome]);
        setActiveChatId(welcome.id);
        setChatsReady(true);
        setError(
          err instanceof Error
            ? err.message
            : "Could not load your chats from Neo4j.",
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authUser]);

  const navigateTo = useCallback((route: string) => {
    if (window.location.pathname !== route) {
      window.history.replaceState({}, "", route);
    }
    setAppRoute(route);
  }, []);

  const handleAuthenticated = useCallback(
    (user: AuthUser) => {
      try {
        localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(user));
      } catch {
        /* ignore */
      }
      setAuthUser(user);
      navigateTo("/");
    },
    [navigateTo],
  );

  const logout = useCallback(() => {
    const token = authUser?.sessionToken;
    if (token) {
      void fetch("/api/auth/logout", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }).catch(() => {});
    }
    try {
      localStorage.removeItem(AUTH_STORAGE_KEY);
    } catch {
      /* ignore */
    }
    const welcome = emptyWelcomeThread();
    skipChatSyncRef.current = true;
    setThreads([welcome]);
    setActiveChatId(welcome.id);
    setChatsReady(false);
    setAuthUser(null);
    setNote(null);
    setError(null);
    navigateTo("/login");
  }, [authUser, navigateTo]);

  useEffect(() => {
    setSpeechCaps({
      stt: getSpeechRecognitionCtor() !== null,
      tts: typeof window.speechSynthesis !== "undefined",
    });
  }, []);

  useEffect(() => {
    const synth = window.speechSynthesis;
    if (!synth) return;

    const chooseVoice = () => {
      const voices = synth.getVoices();
      const englishVoices = voices.filter((voice) =>
        voice.lang.toLowerCase().startsWith("en"),
      );
      const exactNames = [
        "Microsoft Jenny Online (Natural)",
        "Google US English",
        "Samantha",
        "Microsoft Zira",
      ];
      const exactVoice = exactNames.reduce<SpeechSynthesisVoice | null>(
        (selected, name) =>
          selected ||
          englishVoices.find((voice) =>
            voice.name.toLowerCase() === name.toLowerCase(),
          ) ||
          null,
        null,
      );
      const fallbackVoice = englishVoices.find((voice) =>
        /female|natural|google/i.test(voice.name),
      );

      setPreferredVoice(exactVoice || fallbackVoice || englishVoices[0] || null);
    };

    chooseVoice();
    synth.addEventListener("voiceschanged", chooseVoice);
    return () => synth.removeEventListener("voiceschanged", chooseVoice);
  }, []);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.abort();
      } catch {
        /* ignore */
      }
      window.speechSynthesis?.cancel();
    };
  }, []);

  const stopListening = useCallback(() => {
    try {
      recognitionRef.current?.stop();
    } catch {
      /* ignore */
    }
    recognitionRef.current = null;
    setListening(false);
  }, []);

  useEffect(() => {
    if (authUser && window.location.pathname === "/login") {
      navigateTo("/");
    }
    if (!authUser && window.location.pathname !== "/login") {
      navigateTo("/login");
    }
  }, [authUser, navigateTo]);

  const toggleListening = useCallback(() => {
    if (listening) {
      stopListening();
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setNote("Voice typing is not available in this browser.");
      return;
    }
    dictationBaseRef.current = input;
    const r = new Ctor();
    recognitionRef.current = r;
    r.lang = navigator.language || "en-US";
    r.continuous = true;
    r.interimResults = true;
    let accumulated = "";
    r.onresult = (event: any) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const piece = event.results[i]![0]!.transcript;
        if (event.results[i]!.isFinal) accumulated += piece;
        else interim += piece;
      }
      setInput(dictationBaseRef.current + accumulated + interim);
    };
    r.onerror = (event: any) => {
      if (
        event.error === "not-allowed" ||
        event.error === "service-not-allowed"
      ) {
        setError(
          "Microphone access was blocked. Allow the mic for this site in your browser settings.",
        );
      }
      recognitionRef.current = null;
      setListening(false);
    };
    r.onend = () => {
      recognitionRef.current = null;
      setListening(false);
    };
    try {
      r.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      setNote("Could not start the microphone.");
    }
  }, [input, listening, stopListening]);

  const speakMessage = useCallback((messageId: string, text: string) => {
    const synth = window.speechSynthesis;
    if (!synth) return;
    const plain = cleanCoachText(text);
    if (!plain) return;
    if (speakingId === messageId) {
      synth.cancel();
      setSpeakingId(null);
      return;
    }
    synth.cancel();
    const u = new SpeechSynthesisUtterance(plain);
    u.lang = navigator.language || "en-US";
    if (preferredVoice) u.voice = preferredVoice;
    u.rate = 0.95;
    u.pitch = 1.0;
    u.onend = () =>
      setSpeakingId((cur) => (cur === messageId ? null : cur));
    u.onerror = () =>
      setSpeakingId((cur) => (cur === messageId ? null : cur));
    synth.speak(u);
    setSpeakingId(messageId);
  }, [preferredVoice, speakingId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  const selectChat = useCallback(
    (chatId: string) => {
      if (chatId === activeChatId) return;
      try {
        recognitionRef.current?.abort();
      } catch {
        /* ignore */
      }
      recognitionRef.current = null;
      setListening(false);
      window.speechSynthesis?.cancel();
      setSpeakingId(null);
      setActiveChatId(chatId);
      setInput("");
      setEditingMessageId(null);
      setNote(null);
      setError(null);
    },
    [activeChatId],
  );

  const clearAllChats = useCallback(() => {
    const welcome = emptyWelcomeThread();
    if (authUser) {
      void (async () => {
        try {
          await fetch("/api/chats", {
            method: "DELETE",
            headers: authHeaders(authUser),
          });
          await fetch(`/api/chats/${encodeURIComponent(welcome.id)}`, {
            method: "PUT",
            headers: authHeaders(authUser),
            body: JSON.stringify({ chat: welcome }),
          });
        } catch (err) {
          console.warn("[meta-coach] clear chats failed:", err);
        }
      })();
    }
    skipChatSyncRef.current = true;
    setThreads([welcome]);
    setActiveChatId(welcome.id);
    setInput("");
    setEditingMessageId(null);
    setError(null);
    setNote("All chats cleared.");
  }, [authUser]);

  const deleteChat = useCallback(
    (chatId: string) => {
      if (threads.length <= 1) return;
      if (chatId === activeChatId) {
        try {
          recognitionRef.current?.abort();
        } catch {
          /* ignore */
        }
        recognitionRef.current = null;
        setListening(false);
        window.speechSynthesis?.cancel();
        setSpeakingId(null);
        setInput("");
        setEditingMessageId(null);
      }
      const remaining = sortedThreads.filter((t) => t.id !== chatId);
      setThreads((prev) => prev.filter((t) => t.id !== chatId));
      if (chatId === activeChatId && remaining.length > 0) {
        setActiveChatId(remaining[0]!.id);
      }
      if (authUser) {
        void fetch(`/api/chats/${encodeURIComponent(chatId)}`, {
          method: "DELETE",
          headers: authHeaders(authUser),
        }).catch((err) => {
          console.warn("[meta-coach] delete chat failed:", err);
        });
      }
      setError(null);
      setNote("Chat deleted.");
    },
    [activeChatId, authUser, sortedThreads, threads.length],
  );

  const exportPdf = useCallback(() => {
    const doc = new jsPDF({ unit: "pt", format: "a4" });
    const margin = 40;
    const width = doc.internal.pageSize.getWidth() - margin * 2;
    let y = margin;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(16);
    doc.text("BLOOM Meta Coach Session", margin, y);
    y += 24;

    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.text(new Date().toLocaleString(), margin, y);
    y += 22;

    for (const m of messages) {
      const speaker = m.role === "user" ? "You" : "BLOOM Meta Coach";
      doc.setFont("helvetica", "bold");
      doc.setFontSize(11);
      if (y > doc.internal.pageSize.getHeight() - margin) {
        doc.addPage();
        y = margin;
      }
      doc.text(`${speaker}:`, margin, y);
      y += 14;

      doc.setFont("helvetica", "normal");
      doc.setFontSize(11);
      const lines = doc.splitTextToSize(cleanCoachText(m.text), width);
      for (const line of lines) {
        if (y > doc.internal.pageSize.getHeight() - margin) {
          doc.addPage();
          y = margin;
        }
        doc.text(line, margin, y);
        y += 14;
      }
      y += 8;
    }

    doc.save(`meta-coach-session-${Date.now()}.pdf`);
    setNote("PDF exported.");
  }, [messages]);

  const newChat = useCallback(() => {
    try {
      recognitionRef.current?.abort();
    } catch {
      /* ignore */
    }
    recognitionRef.current = null;
    setListening(false);
    window.speechSynthesis?.cancel();
    setSpeakingId(null);
    const newId = id();
    const now = new Date().toISOString();
    setThreads((prev) =>
      [
        {
          id: newId,
          title: "New chat",
          updatedAt: now,
          messages: newWelcomeMessages(),
        },
        ...prev,
      ].slice(0, 50),
    );
    setActiveChatId(newId);
    setInput("");
    setEditingMessageId(null);
    setError(null);
    setNote("Started a new chat.");
  }, []);

  const startEditingLastUserMessage = useCallback(() => {
    if (!lastUserMessageId || loading) return;
    const target = messages.find((m) => m.id === lastUserMessageId);
    if (!target || target.role !== "user") return;
    setEditingMessageId(lastUserMessageId);
    setInput(target.text);
    setError(null);
    setNote("Editing your last message.");
    requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  }, [lastUserMessageId, loading, messages]);

  const cancelEditing = useCallback(() => {
    setEditingMessageId(null);
    setInput("");
    setNote(null);
  }, []);

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || loading) return;

    const chatId = activeChatId;
    const thread = threads.find((t) => t.id === chatId);
    if (!thread) return;

    const wasEditing = Boolean(editingMessageId);
    let nextMessages: Message[] = [];
    if (editingMessageId) {
      const editIndex = thread.messages.findIndex(
        (m) => m.id === editingMessageId && m.role === "user",
      );
      if (editIndex < 0) {
        setEditingMessageId(null);
        setError("Could not find that message to edit. Please try again.");
        return;
      }
      const editedMsg = { ...thread.messages[editIndex]!, text };
      nextMessages = [...thread.messages.slice(0, editIndex), editedMsg];
    } else {
      const userMsg: Message = { id: id(), role: "user", text };
      nextMessages = [...thread.messages, userMsg];
    }

    setInput("");
    setEditingMessageId(null);
    setError(null);
    setNote(null);
    const now = new Date().toISOString();
    const title = chatTitleFromMessages(nextMessages);
    setThreads((prev) =>
      prev.map((t) =>
        t.id === chatId
          ? { ...t, messages: nextMessages, title, updatedAt: now }
          : t,
      ),
    );
    setLoading(true);

    const history = nextMessages.map((m) => ({
      role: m.role,
      text: m.text,
    }));

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ history }),
      });
      const data = (await res.json()) as {
        reply?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      if (!data.reply) {
        throw new Error("Empty response from server.");
      }
      const replyMsg: Message = {
        id: id(),
        role: "model",
        text: data.reply,
      };
      setThreads((prev) =>
        prev.map((t) => {
          if (t.id !== chatId) return t;
          const withReply = [...nextMessages, replyMsg];
          return {
            ...t,
            messages: withReply,
            updatedAt: new Date().toISOString(),
          };
        }),
      );
      if (wasEditing) {
        setNote("Message updated and response regenerated.");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setLoading(false);
    }
  }, [activeChatId, editingMessageId, input, loading, threads]);



  useEffect(() => {
    try {
      localStorage.setItem("meta.sidebarWidth", String(sidebarWidth));
    } catch {}
  }, [sidebarWidth]);

  useEffect(() => {
    try {
      localStorage.setItem("meta.sidebarCollapsed", sidebarCollapsed ? "1" : "0");
    } catch {}
  }, [sidebarCollapsed]);

  useEffect(() => {
    const collapseOnSmallViewport = () => {
      if (window.innerWidth < 800) {
        setSidebarCollapsed(true);
      }
    };

    collapseOnSmallViewport();
    window.addEventListener("resize", collapseOnSmallViewport);
    return () => window.removeEventListener("resize", collapseOnSmallViewport);
  }, []);

  // Resize handlers
  useEffect(() => {
    function onPointerMove(e: PointerEvent) {
      if (!isResizingRef.current) return;
      const clientX = e.clientX;
      const min = 200;
      // Never let the sidebar take more than half the window, so the chat stays usable.
      const max = Math.max(min, Math.min(520, window.innerWidth * 0.5));
      const newWidth = Math.min(max, Math.max(min, clientX));
      setSidebarWidth(newWidth);
    }
    function onPointerUp() {
      isResizingRef.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, []);

  const startResize = useCallback((e: any) => {
    isResizingRef.current = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    // ensure pointer capture
    (e.target as Element).setPointerCapture?.(e.pointerId);
  }, []);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 768px)");
    const handleChange = () => setIsMobileView(mediaQuery.matches);
    mediaQuery.addEventListener("change", handleChange);
    return () => mediaQuery.removeEventListener("change", handleChange);
  }, []);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((s) => !s);
  }, []);

  if (!authUser) {
    return <AuthScreen onAuthenticated={handleAuthenticated} />;
  }

  return (
    <div
      className={`app app-shell ${sidebarCollapsed ? "app-shell--collapsed" : ""}`}
    >
      <aside
        className={`sidebar ${sidebarCollapsed ? "sidebar--collapsed" : ""}`}
        aria-label="Recent chats"
        style={{
          // Phones use the CSS drawer width; only tablet/desktop use the resizable width.
          width: sidebarCollapsed || isMobileView ? undefined : sidebarWidth,
        }}
      >
        <div className="sidebar-brand sidebar-brand-center">
          <div className="sidebar-brand-top">
            <img
              src="/Blooming_BLOOM_LOGO.png"
              alt="BLOOM Meta Coach"
              className="sidebar-logo sidebar-brand-name"
            />
          </div>
          <span className="sidebar-user-name">{authUser.name}</span>
        </div>
        <div className="sidebar-inner" aria-hidden={sidebarCollapsed}>
          <button type="button" className="sidebar-new-chat" onClick={newChat}>
            New chat
          </button>
          <div className="sidebar-search-wrap">
            <SearchIcon />
            <input
              className="sidebar-search"
              type="search"
              placeholder="Search chats..."
              value={chatSearch}
              onChange={(e) => setChatSearch(e.target.value)}
              aria-label="Search recent chats"
            />
          </div>
          <div className="sidebar-section-label">Recent</div>
          <ul className="sidebar-chats">
          {filteredThreads.map((t) => (
            <li key={t.id}>
              <div className="sidebar-chat-row">
                <button
                  type="button"
                  className={
                    t.id === activeChatId
                      ? "sidebar-chat sidebar-chat--active"
                      : "sidebar-chat"
                  }
                  onClick={() => selectChat(t.id)}
                >
                  <span className="sidebar-chat-title">{t.title}</span>
                  <span className="sidebar-chat-meta">
                    {new Date(t.updatedAt).toLocaleDateString(undefined, {
                      month: "short",
                      day: "numeric",
                    })}
                  </span>
                </button>
                {threads.length > 1 ? (
                  <button
                    type="button"
                    className="sidebar-chat-delete"
                    onClick={() => deleteChat(t.id)}
                    aria-label={`Delete chat: ${t.title}`}
                    title="Delete chat"
                  >
                    <DeleteIcon />
                  </button>
                ) : null}
              </div>
            </li>
          ))}
          </ul>
          {filteredThreads.length === 0 ? (
            <p className="sidebar-empty">No chats match your search.</p>
          ) : null}
          <div className="sidebar-footer">
          <button
            type="button"
            className="sidebar-clear ghost-btn"
            onClick={logout}
          >
            Sign out
          </button>
          {threads.length > 1 ? (
            <button
              type="button"
              className="sidebar-clear ghost-btn"
              onClick={clearAllChats}
            >
              Clear all chats
            </button>
          ) : null}
        </div>
        </div>
      </aside>
      {isMobileView && !sidebarCollapsed ? (
        <button
          type="button"
          className="sidebar-backdrop"
          onClick={() => setSidebarCollapsed(true)}
          aria-label="Close sidebar"
        />
      ) : null}
      {/* Fixed toggle placed outside the sidebar so it always sits above content */}
      <button
        type="button"
        className="sidebar-toggle"
        onClick={toggleSidebar}
        aria-pressed={sidebarCollapsed}
        title={sidebarCollapsed ? "Open sidebar" : "Close sidebar"}
        style={{
          left: isMobileView ? 12 : sidebarCollapsed ? 8 : Math.max(12, sidebarWidth - 18),
        }}
      >
        <svg
          viewBox="0 0 24 24"
          width="16"
          height="16"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden
          className={sidebarCollapsed ? "chev chev-right" : "chev chev-left"}
        >
          <path d="M8 5l8 7-8 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {/* Resizer handle */}
      {!sidebarCollapsed && (
        <div
          className="sidebar-resizer"
          onPointerDown={startResize}
          style={{ left: sidebarWidth }}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
        />
      )}

      <div className="app-main">
        <header className="app-header">
          <div className="header-main">
            <h1 className="app-title">BLOOM Meta Coach</h1>
            <p className="app-sub">
              Your thinking partner for clear, practical next steps.
            </p>
          </div>
          <div className="header-actions">
            <button type="button" className="ghost-btn" onClick={exportPdf}>
              Export PDF
            </button>
          </div>
        </header>

        <main className="chat">
          <div className="chat-scroll">
            <ul className="messages" aria-live="polite">
              {messages.map((m) => (
                <li
                  key={m.id}
                  className={`bubble bubble--${m.role}`}
                >
                  <span className="bubble-label">
                    {m.role === "user" ? "You" : "BLOOM Meta Coach"}
                  </span>
                  <div className="bubble-text">
                    {m.role === "model" ? formatCoachText(m.text) : cleanCoachText(m.text)}
                  </div>
                  {m.role === "user" && m.id === lastUserMessageId ? (
                    <div className="bubble-tools">
                      <button
                        type="button"
                        className="bubble-edit"
                        onClick={startEditingLastUserMessage}
                        disabled={loading}
                        aria-label="Edit your last message"
                      >
                        Edit
                      </button>
                    </div>
                  ) : null}
                  {m.role === "model" && speechCaps.tts ? (
                    <div className="bubble-tools">
                      <button
                        type="button"
                        className="bubble-speak"
                        onClick={() => speakMessage(m.id, m.text)}
                        aria-pressed={speakingId === m.id}
                        aria-label={
                          speakingId === m.id
                            ? "Stop reading"
                            : "Read this reply aloud"
                        }
                      >
                        {speakingId === m.id ? "Stop" : "Listen"}
                      </button>
                    </div>
                  ) : null}
                </li>
              ))}
              {loading && (
                <li className="bubble bubble--model bubble--typing">
                  <span className="bubble-label">BLOOM Meta Coach</span>
                  <div className="typing" aria-hidden>
                    <span />
                    <span />
                    <span />
                  </div>
                </li>
              )}
            </ul>

            <div ref={bottomRef} />

            {error && (
              <div className="banner banner--error" role="alert">
                {error}
              </div>
            )}
            {note && <div className="banner banner--ok">{note}</div>}
            {!messages.some((m) => m.role === "user") && (
              <div className="starters">
                {starterPrompts.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="starter"
                    onClick={() => setInput(p)}
                  >
                    {p}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Composer sits outside the scrollable area so it stays pinned */}
          <div className="composer-wrap">
            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <textarea
                ref={composerRef}
                className="composer-input"
                rows={2}
                placeholder={
                  editingMessageId
                    ? "Edit your message, then send to regenerate…"
                    : "Share what’s on your mind…"
                }
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
                disabled={
                  loading || !ready?.canChat || listening
                }
                aria-label="Your message"
              />
              {speechCaps.stt ? (
                <button
                  type="button"
                  className={
                    listening ? "composer-mic composer-mic--on" : "composer-mic"
                  }
                  onClick={() => toggleListening()}
                  disabled={loading || !ready?.canChat}
                  aria-pressed={listening}
                  aria-label={listening ? "Stop dictation" : "Dictate with microphone"}
                  title={listening ? "Stop dictation" : "Dictate"}
                >
                  <MicIcon />
                </button>
              ) : null}
              <button
                type="submit"
                className="composer-send"
                disabled={loading || !ready?.canChat}
              >
                {loading ? "…" : editingMessageId ? "Save" : "Send"}
              </button>
              {editingMessageId ? (
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={cancelEditing}
                  disabled={loading}
                >
                  Cancel
                </button>
              ) : null}
            </form>
            {ready && !ready.canChat ? (
              <p className="composer-hint">The coach is getting things ready. Please try again shortly.</p>
            ) : null}
          </div>
        </main>
      </div>
    </div>
  );
}
