import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
  agent?: string;
  sources?: Array<{ documentId: string; title: string }>;
}

export interface ChatThread {
  id: string;
  title: string;
  channel: string;
  status: string;
  contact?: { id: string; name: string; email: string } | null;
  updatedAt: string;
  messageCount: number;
  lastMessage?: string | null;
  hasPendingApproval?: boolean;
}

const mockThreads: ChatThread[] = [
  {
    id: "th_001",
    title: "Dúvidas pós-cirúrgicas",
    channel: "WEB",
    status: "open",
    contact: { id: "c_1", name: "Marcos Pereira", email: "marcos@example.com" },
    updatedAt: "2026-06-02T09:00:00Z",
    messageCount: 8,
    lastMessage: "Quais são as orientações pós-operatórias?",
  },
  {
    id: "th_002",
    title: "Agendamento de avaliação",
    channel: "WHATSAPP",
    status: "open",
    contact: { id: "c_2", name: "Beatriz Lima", email: "beatriz@example.com" },
    updatedAt: "2026-06-01T16:00:00Z",
    messageCount: 4,
    lastMessage: "Tem horário para amanhã à tarde?",
  },
  {
    id: "th_003",
    title: "Resultado de exames",
    channel: "EMAIL",
    status: "closed",
    contact: { id: "c_3", name: "Carlos Souza", email: "carlos@example.com" },
    updatedAt: "2026-05-30T11:00:00Z",
    messageCount: 3,
    lastMessage: "Obrigado pelo retorno!",
  },
];

const mockMessages: Record<string, ChatMessage[]> = {
  th_001: [
    { id: "m1", role: "user", content: "Quais são as orientações pós-operatórias para o paciente Marcos?", createdAt: "2026-06-02T08:55:00Z" },
    { id: "m2", role: "assistant", content: "De acordo com o protocolo pós-operatório da clínica, recomenda-se repouso por 48h, uso da medicação prescrita e retorno em 7 dias.", createdAt: "2026-06-02T08:55:30Z", agent: "Assistente IA", sources: [{ documentId: "d_001", title: "Protocolo pós-operatório.pdf" }] },
  ],
  th_002: [
    { id: "m1", role: "user", content: "Tem horário para avaliação amanhã à tarde?", createdAt: "2026-06-01T15:50:00Z" },
    { id: "m2", role: "assistant", content: "Sim, temos disponibilidade às 14h e 16h30. Posso confirmar uma dessas opções?", createdAt: "2026-06-01T15:50:30Z", agent: "Assistente IA" },
  ],
  th_003: [
    { id: "m1", role: "user", content: "Gostaria do resultado do exame.", createdAt: "2026-05-30T10:50:00Z" },
    { id: "m2", role: "assistant", content: "Seu exame está disponível no portal. Resultado: dentro da normalidade.", createdAt: "2026-05-30T10:51:00Z", agent: "Assistente IA" },
    { id: "m3", role: "user", content: "Obrigado pelo retorno!", createdAt: "2026-05-30T11:00:00Z" },
  ],
};

export const chatService = {
  async listThreads(): Promise<ChatThread[]> {
    if (USE_MOCKS) return mockDelay([...mockThreads]);
    return apiFetch<ChatThread[]>("/conversations");
  },

  async createThread(title?: string): Promise<ChatThread> {
    if (USE_MOCKS) {
      const t: ChatThread = {
        id: `th_${Date.now()}`,
        title: title ?? "Nova conversa",
        channel: "WEB",
        status: "open",
        contact: null,
        updatedAt: new Date().toISOString(),
        messageCount: 0,
        lastMessage: null,
      };
      mockThreads.unshift(t);
      return mockDelay(t, 300);
    }
    return apiFetch<ChatThread>("/conversations", {
      method: "POST",
      body: { title: title ?? "Nova conversa" },
    });
  },

  async getMessages(threadId: string): Promise<ChatMessage[]> {
    if (USE_MOCKS) return mockDelay([...(mockMessages[threadId] ?? [])]);
    return apiFetch<ChatMessage[]>(`/conversations/${threadId}/messages`);
  },

  async sendMessage(threadId: string, content: string): Promise<ChatMessage> {
    if (USE_MOCKS) {
      const reply: ChatMessage = {
        id: `m_${Date.now()}`,
        role: "assistant",
        content: `Recebi sua mensagem: "${content}". Em produção isso chamaria o pipeline RAG do backend.`,
        createdAt: new Date().toISOString(),
        agent: "Assistente IA",
      };
      const list = mockMessages[threadId] ?? (mockMessages[threadId] = []);
      list.push(reply);
      const t = mockThreads.find((th) => th.id === threadId);
      if (t) { t.messageCount = list.length; t.updatedAt = new Date().toISOString(); t.lastMessage = content.slice(0, 80); }
      return mockDelay(reply, 700);
    }
    return apiFetch<ChatMessage>(`/conversations/${threadId}/messages`, {
      method: "POST",
      body: { content },
    });
  },

  async updateStatus(threadId: string, status: string): Promise<void> {
    if (USE_MOCKS) {
      const t = mockThreads.find((th) => th.id === threadId);
      if (t) t.status = status;
      return mockDelay(undefined as unknown as void, 200);
    }
    await apiFetch(`/conversations/${threadId}/status`, { method: "PATCH", body: { status } });
  },
};
