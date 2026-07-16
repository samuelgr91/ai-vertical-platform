import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Bot, Mail, MessageSquare, Plus, Send, Smartphone, X } from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useAsync } from "@/hooks/useAsync";
import { chatService, type ChatMessage, type ChatThread } from "@/services/chatService";

export const Route = createFileRoute("/_app/inbox")({
  head: () => ({ meta: [{ title: "Inbox — AI Vertical Platform" }] }),
  component: InboxPage,
});

const channelIcon = {
  WEB: MessageSquare,
  WHATSAPP: Smartphone,
  EMAIL: Mail,
};

const channelLabel: Record<string, string> = {
  WEB: "Web",
  WHATSAPP: "WhatsApp",
  EMAIL: "E-mail",
  INTERNAL: "Interno",
};

function relTime(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "agora";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function initials(name?: string) {
  if (!name) return "?";
  return name.split(" ").map((n) => n[0]).slice(0, 2).join("").toUpperCase();
}

function ThreadItem({
  thread,
  active,
  onClick,
}: {
  thread: ChatThread;
  active: boolean;
  onClick: () => void;
}) {
  const Icon = channelIcon[thread.channel as keyof typeof channelIcon] ?? MessageSquare;
  return (
    <button
      onClick={onClick}
      className={`w-full text-left px-4 py-3 border-b border-border/40 transition-colors hover:bg-muted/50 ${active ? "bg-muted/70" : ""}`}
    >
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-foreground text-background text-xs font-semibold">
          {initials(thread.contact?.name)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1">
            <p className="truncate text-sm font-medium">{thread.contact?.name ?? thread.title}</p>
            <span className="shrink-0 text-[10px] text-muted-foreground">{relTime(thread.updatedAt)}</span>
          </div>
          <div className="flex items-center gap-1.5 mt-0.5">
            <Icon className="h-3 w-3 text-muted-foreground shrink-0" />
            <p className="truncate text-xs text-muted-foreground">{thread.lastMessage ?? thread.title}</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 mt-1">
            <Badge variant={thread.status === "open" ? "default" : "secondary"} className="h-4 rounded-full px-1.5 text-[9px]">
              {thread.status === "open" ? "Aberto" : "Fechado"}
            </Badge>
            <Badge variant="outline" className="h-4 rounded-full px-1.5 text-[9px]">
              {channelLabel[thread.channel] ?? thread.channel}
            </Badge>
            {thread.hasPendingApproval && (
              <Badge variant="destructive" className="h-4 rounded-full px-1.5 text-[9px]">
                Aguardando aprovação
              </Badge>
            )}
          </div>
        </div>
      </div>
    </button>
  );
}

function MessageBubble({ msg }: { msg: ChatMessage }) {
  const isUser = msg.role === "user";
  return (
    <div className={`flex gap-2 ${isUser ? "flex-row-reverse" : "flex-row"}`}>
      {!isUser && (
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted mt-1">
          <Bot className="h-3.5 w-3.5 text-muted-foreground" />
        </div>
      )}
      <div className={`max-w-[75%] rounded-2xl px-3.5 py-2.5 text-sm ${isUser ? "bg-foreground text-background" : "bg-muted text-foreground"}`}>
        <p className="leading-relaxed whitespace-pre-wrap">{msg.content}</p>
        {msg.sources && msg.sources.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {msg.sources.map((s) => (
              <span key={s.documentId} className="inline-block rounded-full bg-background/20 px-2 py-0.5 text-[10px] opacity-80">
                {s.title}
              </span>
            ))}
          </div>
        )}
        <p className={`mt-1 text-[10px] ${isUser ? "text-background/60 text-right" : "text-muted-foreground"}`}>
          {new Date(msg.createdAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}
          {msg.agent && ` · ${msg.agent}`}
        </p>
      </div>
    </div>
  );
}

function ConversationView({
  thread,
  onStatusChange,
}: {
  thread: ChatThread;
  onStatusChange: (id: string, status: string) => void;
}) {
  const messages = useAsync(() => chatService.getMessages(thread.id), [thread.id]);
  const [localMsgs, setLocalMsgs] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (messages.data) setLocalMsgs(messages.data);
  }, [messages.data]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [localMsgs]);

  const handleSend = async () => {
    if (!draft.trim() || sending || thread.status === "closed") return;
    setSending(true);
    const optimistic: ChatMessage = {
      id: `tmp_${Date.now()}`,
      role: "user",
      content: draft.trim(),
      createdAt: new Date().toISOString(),
    };
    setLocalMsgs((prev) => [...prev, optimistic]);
    setDraft("");
    try {
      const reply = await chatService.sendMessage(thread.id, optimistic.content);
      setLocalMsgs((prev) => [...prev, reply]);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSend(); }
  };

  const toggleStatus = async () => {
    const next = thread.status === "open" ? "closed" : "open";
    await chatService.updateStatus(thread.id, next);
    onStatusChange(thread.id, next);
  };

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border/60 px-5 py-3">
        <div>
          <p className="text-sm font-semibold">{thread.contact?.name ?? thread.title}</p>
          <p className="text-xs text-muted-foreground">
            {channelLabel[thread.channel] ?? thread.channel}
            {thread.contact?.email ? ` · ${thread.contact.email}` : ""}
          </p>
        </div>
        <Button
          variant={thread.status === "open" ? "outline" : "secondary"}
          size="sm"
          className="h-7 gap-1.5 text-xs"
          onClick={toggleStatus}
        >
          {thread.status === "open" ? (
            <><X className="h-3.5 w-3.5" />Fechar</>
          ) : (
            <>Reabrir</>
          )}
        </Button>
      </div>

      {/* Messages */}
      <ScrollArea className="flex-1 px-5 py-4">
        {messages.loading && <LoadingState variant="skeleton-rows" rows={3} />}
        {messages.error && <ErrorState onRetry={messages.refetch} />}
        <div className="space-y-3">
          {localMsgs.map((msg) => <MessageBubble key={msg.id} msg={msg} />)}
        </div>
        <div ref={bottomRef} />
      </ScrollArea>

      {/* Input */}
      <div className="border-t border-border/60 p-4">
        {thread.status === "closed" ? (
          <p className="text-center text-xs text-muted-foreground py-2">Conversa fechada. Reabra para enviar mensagens.</p>
        ) : (
          <div className="flex items-end gap-2">
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Escreva uma mensagem… (Enter para enviar)"
              className="min-h-[60px] max-h-[120px] resize-none text-sm"
              disabled={sending}
            />
            <Button size="icon" className="h-9 w-9 shrink-0" onClick={handleSend} disabled={!draft.trim() || sending}>
              <Send className="h-4 w-4" />
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function InboxPage() {
  const threads = useAsync(() => chatService.listThreads());
  const [localThreads, setLocalThreads] = useState<ChatThread[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<"all" | "open" | "closed">("open");

  useEffect(() => {
    if (threads.data) {
      setLocalThreads(threads.data);
      if (!selectedId && threads.data.length > 0) setSelectedId(threads.data[0].id);
    }
  }, [threads.data]);

  const filtered = localThreads
    .filter((t) => {
      if (tab === "open") return t.status === "open";
      if (tab === "closed") return t.status === "closed";
      return true;
    })
    .sort((a, b) => {
      if (a.hasPendingApproval && !b.hasPendingApproval) return -1;
      if (!a.hasPendingApproval && b.hasPendingApproval) return 1;
      return 0;
    });

  const selected = localThreads.find((t) => t.id === selectedId) ?? null;

  const handleStatusChange = (id: string, status: string) => {
    setLocalThreads((prev) => prev.map((t) => t.id === id ? { ...t, status } : t));
  };

  const handleNewThread = async () => {
    const t = await chatService.createThread();
    setLocalThreads((prev) => [t, ...prev]);
    setSelectedId(t.id);
  };

  return (
    <div className="flex h-[calc(100vh-3.5rem)] flex-col">
      <div className="px-6 pt-6 pb-3">
        <PageHeader
          title="Inbox"
          description="Conversas com contatos via web, WhatsApp e e-mail."
          actions={
            <Button size="sm" className="gap-1.5" onClick={handleNewThread}>
              <Plus className="h-4 w-4" />
              Nova conversa
            </Button>
          }
        />
      </div>

      {threads.loading && <div className="px-6"><LoadingState variant="skeleton-rows" rows={5} /></div>}
      {threads.error && <div className="px-6"><ErrorState onRetry={threads.refetch} /></div>}

      {!threads.loading && !threads.error && (
        <div className="flex flex-1 overflow-hidden border-t border-border/60">
          {/* Left panel — thread list */}
          <div className="flex w-80 shrink-0 flex-col border-r border-border/60">
            <div className="px-3 py-2 border-b border-border/40">
              <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
                <TabsList className="h-7 w-full">
                  <TabsTrigger value="all" className="flex-1 text-xs h-5">Todos</TabsTrigger>
                  <TabsTrigger value="open" className="flex-1 text-xs h-5">Abertos</TabsTrigger>
                  <TabsTrigger value="closed" className="flex-1 text-xs h-5">Fechados</TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
            <ScrollArea className="flex-1">
              {filtered.length === 0 ? (
                <p className="px-4 py-8 text-center text-xs text-muted-foreground">Nenhuma conversa</p>
              ) : (
                filtered.map((t) => (
                  <ThreadItem
                    key={t.id}
                    thread={t}
                    active={t.id === selectedId}
                    onClick={() => setSelectedId(t.id)}
                  />
                ))
              )}
            </ScrollArea>
          </div>

          {/* Right panel — messages */}
          <div className="flex flex-1 flex-col overflow-hidden">
            {selected ? (
              <ConversationView
                key={selected.id}
                thread={selected}
                onStatusChange={handleStatusChange}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center">
                <p className="text-sm text-muted-foreground">Selecione uma conversa</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
