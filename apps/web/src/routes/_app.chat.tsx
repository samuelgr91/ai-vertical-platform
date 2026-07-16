import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Bot, FileText, Loader2, MessageSquare, Plus, Send, User } from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { EmptyState } from "@/components/shared/EmptyState";
import { LoadingState } from "@/components/shared/LoadingState";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { useAsync } from "@/hooks/useAsync";
import { API_URL, USE_MOCKS } from "@/services/api";
import { chatService, type ChatMessage, type ChatThread } from "@/services/chatService";
import { agentService, type Agent } from "@/services/agentService";

export const Route = createFileRoute("/_app/chat")({
  head: () => ({ meta: [{ title: "Chat com IA — AI Vertical Platform" }] }),
  component: ChatPage,
});

const TOOL_LABELS: Record<string, string> = {
  rag_search: "🔍 Buscando nos documentos...",
  get_documents: "📄 Consultando documentos...",
  get_contacts: "👤 Buscando paciente...",
  schedule_appointment: "📅 Verificando agenda...",
  create_case_note: "📋 Registrando no prontuário...",
};

function ChatPage() {
  const threads = useAsync(() => chatService.listThreads());
  const agents = useAsync(() => agentService.list());
  const [threadList, setThreadList] = useState<ChatThread[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [creatingThread, setCreatingThread] = useState(false);
  const [streamingContent, setStreamingContent] = useState("");
  const [currentTool, setCurrentTool] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (threads.data) {
      setThreadList(threads.data);
      if (!activeId && threads.data.length > 0) setActiveId(threads.data[0].id);
    }
  }, [threads.data, activeId]);

  useEffect(() => {
    if (agents.data && !selectedAgentId) {
      const first = agents.data.find((a) => a.status === "active");
      if (first) setSelectedAgentId(first.id);
    }
  }, [agents.data, selectedAgentId]);

  useEffect(() => {
    if (!activeId) return;
    setLoadingMsgs(true);
    chatService
      .getMessages(activeId)
      .then(setMessages)
      .finally(() => setLoadingMsgs(false));
  }, [activeId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending, streamingContent]);

  async function handleNewThread() {
    setCreatingThread(true);
    try {
      const thread = await chatService.createThread();
      setThreadList((prev) => [thread, ...prev]);
      setActiveId(thread.id);
      setMessages([]);
    } finally {
      setCreatingThread(false);
    }
  }

  async function onSend(e: FormEvent) {
    e.preventDefault();
    if (!input.trim() || !activeId || sending) return;

    const userMsg: ChatMessage = {
      id: `local_${Date.now()}`,
      role: "user",
      content: input.trim(),
      createdAt: new Date().toISOString(),
    };
    setMessages((m) => [...m, userMsg]);
    setInput("");
    setSending(true);
    setStreamingContent("");

    if (!selectedAgentId || USE_MOCKS) {
      try {
        const reply = await chatService.sendMessage(activeId, userMsg.content);
        setMessages((m) => [...m, reply]);
        setThreadList((prev) =>
          prev.map((t) =>
            t.id === activeId ? { ...t, messageCount: t.messageCount + 2, updatedAt: new Date().toISOString() } : t,
          ),
        );
      } finally {
        setSending(false);
      }
      return;
    }

    try {
      const token = localStorage.getItem("avp.token");
      const response = await fetch(`${API_URL}/agents/${selectedAgentId}/run/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ input: userMsg.content, conversationId: activeId }),
      });

      if (!response.ok || !response.body) throw new Error(`Stream error: ${response.status}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let fullContent = "";
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const raw = line.slice(6).trim();
          if (raw === "[DONE]") continue;
          try {
            const evt = JSON.parse(raw) as { type: string; content?: string; tool?: string };
            if (evt.type === "token" && evt.content) {
              fullContent += evt.content;
              setStreamingContent(fullContent);
            } else if (evt.type === "tool_call") {
              setCurrentTool(evt.tool ?? null);
            } else if (evt.type === "tool_result" || evt.type === "done") {
              setCurrentTool(null);
            }
          } catch {
            // skip malformed SSE lines
          }
        }
      }

      if (fullContent) {
        const assistantMsg: ChatMessage = {
          id: `stream_${Date.now()}`,
          role: "assistant",
          content: fullContent,
          createdAt: new Date().toISOString(),
          agent: "Assistente IA",
        };
        setMessages((m) => [...m, assistantMsg]);
      }
      setThreadList((prev) =>
        prev.map((t) =>
          t.id === activeId ? { ...t, messageCount: t.messageCount + 2, updatedAt: new Date().toISOString() } : t,
        ),
      );
    } catch {
      setMessages((m) => [
        ...m,
        {
          id: `err_${Date.now()}`,
          role: "assistant",
          content: "Não foi possível processar sua mensagem. Tente novamente.",
          createdAt: new Date().toISOString(),
        },
      ]);
    } finally {
      setSending(false);
      setStreamingContent("");
      setCurrentTool(null);
    }
  }

  const activeAgents = agents.data?.filter((a) => a.status === "active") ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Chat com IA"
        description="Converse com o assistente RAG. As respostas são geradas com base nos documentos indexados."
      />

      <div className="grid gap-4 lg:grid-cols-[280px_1fr]">
        {/* Thread list */}
        <Card className="flex h-[70vh] flex-col rounded-xl border-border/60 shadow-sm">
          <div className="flex items-center justify-between border-b border-border/60 p-3">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Conversas</p>
            <Button
              size="icon"
              variant="ghost"
              className="h-6 w-6"
              onClick={handleNewThread}
              disabled={creatingThread}
              title="Nova conversa"
            >
              {creatingThread ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
            </Button>
          </div>
          {activeAgents.length > 0 && (
            <div className="border-b border-border/40 px-3 py-2">
              <label className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Agente</label>
              <select
                value={selectedAgentId ?? ""}
                onChange={(e) => setSelectedAgentId(e.target.value || null)}
                className="mt-1 w-full rounded-md border border-input bg-background px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
              >
                {activeAgents.map((a: Agent) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </div>
          )}
          {threads.loading && <LoadingState variant="skeleton-rows" rows={3} />}
          {!threads.loading && threadList.length === 0 && (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
              <p className="text-xs text-muted-foreground">Nenhuma conversa ainda.</p>
              <Button size="sm" variant="outline" onClick={handleNewThread} disabled={creatingThread}>
                <Plus className="mr-1.5 h-3.5 w-3.5" /> Nova conversa
              </Button>
            </div>
          )}
          {threadList.length > 0 && (
            <ScrollArea className="flex-1">
              <div className="p-2">
                {threadList.map((t) => (
                  <button
                    key={t.id}
                    onClick={() => setActiveId(t.id)}
                    className={cn(
                      "block w-full rounded-md px-3 py-2 text-left text-sm transition hover:bg-muted",
                      activeId === t.id && "bg-muted",
                    )}
                  >
                    <p className="line-clamp-1 font-medium">{t.title}</p>
                    <p className="text-xs text-muted-foreground">{t.messageCount} mensagens</p>
                  </button>
                ))}
              </div>
            </ScrollArea>
          )}
        </Card>

        {/* Conversation */}
        <Card className="flex h-[70vh] flex-col rounded-xl border-border/60 shadow-sm">
          {!activeId && (
            <EmptyState icon={MessageSquare} title="Selecione uma conversa" description="Escolha uma thread à esquerda ou crie uma nova." />
          )}
          {activeId && (
            <>
              <ScrollArea className="flex-1 p-5">
                {loadingMsgs && <LoadingState />}
                {!loadingMsgs && messages.length === 0 && !streamingContent && (
                  <p className="py-10 text-center text-sm text-muted-foreground">Nenhuma mensagem ainda. Comece a conversar!</p>
                )}
                <div className="space-y-4">
                  {messages.map((m) => (
                    <MessageBubble key={m.id} m={m} />
                  ))}
                  {currentTool && (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Bot className="h-3.5 w-3.5" />
                      <Loader2 className="h-3 w-3 animate-spin" />
                      <span>{TOOL_LABELS[currentTool] ?? `Executando ${currentTool}...`}</span>
                    </div>
                  )}
                  {streamingContent && !currentTool && (
                    <MessageBubble
                      m={{
                        id: "streaming",
                        role: "assistant",
                        content: streamingContent,
                        createdAt: new Date().toISOString(),
                        agent: "Assistente IA",
                      }}
                    />
                  )}
                  {sending && !streamingContent && !currentTool && (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Bot className="h-3.5 w-3.5" />
                      <Loader2 className="h-3 w-3 animate-spin" />
                      <span>Assistente digitando…</span>
                    </div>
                  )}
                  <div ref={endRef} />
                </div>
              </ScrollArea>

              <form onSubmit={onSend} className="flex items-end gap-2 border-t border-border/60 p-3">
                <Textarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder="Pergunte algo ao assistente…"
                  rows={2}
                  className="min-h-[60px] resize-none"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      onSend(e as unknown as FormEvent);
                    }
                  }}
                />
                <Button type="submit" size="icon" disabled={sending || !input.trim()}>
                  <Send className="h-4 w-4" />
                </Button>
              </form>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}

function MessageBubble({ m }: { m: ChatMessage }) {
  const isUser = m.role === "user";
  return (
    <div className={cn("flex gap-3", isUser ? "justify-end" : "justify-start")}>
      {!isUser && (
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-foreground text-background">
          <Bot className="h-3.5 w-3.5" />
        </div>
      )}
      <div className={cn("max-w-[75%] space-y-2", isUser && "items-end")}>
        {!isUser && m.agent && <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">{m.agent}</p>}
        <div
          className={cn(
            "rounded-2xl px-4 py-2.5 text-sm leading-relaxed",
            isUser ? "bg-foreground text-background" : "bg-muted text-foreground",
          )}
        >
          {m.content}
        </div>
        {m.sources && m.sources.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {m.sources.map((s) => (
              <Badge key={s.documentId} variant="outline" className="gap-1 rounded-full text-[10px]">
                <FileText className="h-3 w-3" />
                {s.title}
              </Badge>
            ))}
          </div>
        )}
      </div>
      {isUser && (
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted">
          <User className="h-3.5 w-3.5" />
        </div>
      )}
    </div>
  );
}
