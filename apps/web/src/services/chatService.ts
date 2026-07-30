import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
  agent?: string;
  sources?: Array<{ documentId: string; title: string }>;
  processingStatus?: MessageProcessingStatus | null;
  correlationId?: string | null;
}

export type MessageProcessingStatus =
  | "PENDING_ENQUEUE"
  | "ENQUEUE_FAILED"
  | "QUEUED"
  | "PROCESSING"
  | "RETRY_SCHEDULED"
  | "COMPLETED"
  | "FAILED";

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
  needsHandoff?: boolean;
  handoffReason?: string | null;
}

export interface MessageProcessingDetail {
  id: string;
  processingStatus: MessageProcessingStatus | null;
  processingAttemptCount: number;
  processingMaxAttempts: number | null;
  processingLastErrorCode: string | null;
  processingLastErrorMessage: string | null;
  processingStartedAt: string | null;
  processingCompletedAt: string | null;
  processingFailedAt: string | null;
  processingFallbackAt: string | null;
  processingReprocessCount: number;
  processingLastReprocessReason: string | null;
  processingLastReprocessedBy: string | null;
  processingLastReprocessedAt: string | null;
  processingAttempts: Array<{
    attemptNumber: number;
    queueAttempt: number;
    status: string;
    errorCode: string | null;
    errorMessage: string | null;
    startedAt: string;
    finishedAt: string | null;
  }>;
  reply: {
    id: string;
    outboundDeliveries: Array<{
      channel: string;
      chunkIndex: number;
      status: string;
      attemptCount: number;
      providerMessageId: string | null;
      lastErrorCode: string | null;
      sentAt: string | null;
    }>;
  } | null;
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
    {
      id: "m1",
      role: "user",
      content: "Quais são as orientações pós-operatórias para o paciente Marcos?",
      createdAt: "2026-06-02T08:55:00Z",
    },
    {
      id: "m2",
      role: "assistant",
      content:
        "De acordo com o protocolo pós-operatório da clínica, recomenda-se repouso por 48h, uso da medicação prescrita e retorno em 7 dias.",
      createdAt: "2026-06-02T08:55:30Z",
      agent: "Assistente IA",
      sources: [{ documentId: "d_001", title: "Protocolo pós-operatório.pdf" }],
    },
  ],
  th_002: [
    {
      id: "m1",
      role: "user",
      content: "Tem horário para avaliação amanhã à tarde?",
      createdAt: "2026-06-01T15:50:00Z",
    },
    {
      id: "m2",
      role: "assistant",
      content: "Sim, temos disponibilidade às 14h e 16h30. Posso confirmar uma dessas opções?",
      createdAt: "2026-06-01T15:50:30Z",
      agent: "Assistente IA",
    },
  ],
  th_003: [
    {
      id: "m1",
      role: "user",
      content: "Gostaria do resultado do exame.",
      createdAt: "2026-05-30T10:50:00Z",
    },
    {
      id: "m2",
      role: "assistant",
      content: "Seu exame está disponível no portal. Resultado: dentro da normalidade.",
      createdAt: "2026-05-30T10:51:00Z",
      agent: "Assistente IA",
    },
    {
      id: "m3",
      role: "user",
      content: "Obrigado pelo retorno!",
      createdAt: "2026-05-30T11:00:00Z",
    },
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
      if (t) {
        t.messageCount = list.length;
        t.updatedAt = new Date().toISOString();
        t.lastMessage = content.slice(0, 80);
      }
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

  async getProcessingStatus(threadId: string, messageId: string): Promise<MessageProcessingDetail> {
    if (USE_MOCKS) {
      return mockDelay({
        id: messageId,
        processingStatus: "COMPLETED",
        processingAttemptCount: 1,
        processingMaxAttempts: 3,
        processingLastErrorCode: null,
        processingLastErrorMessage: null,
        processingStartedAt: new Date(Date.now() - 1_200).toISOString(),
        processingCompletedAt: new Date().toISOString(),
        processingFailedAt: null,
        processingFallbackAt: null,
        processingReprocessCount: 0,
        processingLastReprocessReason: null,
        processingLastReprocessedBy: null,
        processingLastReprocessedAt: null,
        processingAttempts: [
          {
            attemptNumber: 1,
            queueAttempt: 1,
            status: "SUCCEEDED",
            errorCode: null,
            errorMessage: null,
            startedAt: new Date(Date.now() - 1_200).toISOString(),
            finishedAt: new Date().toISOString(),
          },
        ],
        reply: {
          id: `${messageId}-reply`,
          outboundDeliveries: [
            {
              channel: "whatsapp",
              chunkIndex: 0,
              status: "SENT",
              attemptCount: 1,
              providerMessageId: "mock-provider-id",
              lastErrorCode: null,
              sentAt: new Date().toISOString(),
            },
          ],
        },
      });
    }
    return apiFetch<MessageProcessingDetail>(
      `/conversations/${threadId}/messages/${messageId}/processing`,
    );
  },

  async reprocessMessage(
    threadId: string,
    messageId: string,
    reason: string,
  ): Promise<{ jobId: string; seq: number; queued: boolean }> {
    if (USE_MOCKS) {
      return mockDelay({
        jobId: `inbound-message:${messageId}`,
        seq: 1,
        queued: true,
      });
    }
    return apiFetch(`/conversations/${threadId}/messages/${messageId}/reprocess`, {
      method: "POST",
      body: { reason },
    });
  },
};
