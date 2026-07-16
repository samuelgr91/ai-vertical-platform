import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export type ApprovalStatus = "pending" | "approved" | "rejected";

export interface Approval {
  id: string;
  agentName: string;
  conversationTitle: string;
  contactName: string;
  reason: string;
  preview: string;
  status: ApprovalStatus;
  requestedAt: string;
}

const mocks: Approval[] = [
  { id: "ap_001", agentName: "Pré-consulta", conversationTitle: "Dúvidas pós-cirúrgicas — Marcos", contactName: "Marcos Pereira", reason: "Resposta inclui orientação clínica sensível.", preview: "Sugiro retomar a medicação prescrita após 48h e observar sinais de inflamação. Em caso de febre, retornar imediatamente.", status: "pending", requestedAt: "2026-06-02T09:01:00Z" },
  { id: "ap_002", agentName: "Follow-up", conversationTitle: "Confirmação de cirurgia", contactName: "Felipe Castro", reason: "Envio externo de mensagem para paciente VIP.", preview: "Olá Felipe, confirmamos seu procedimento para 05/06 às 09h. Lembramos do jejum de 8h.", status: "pending", requestedAt: "2026-06-02T08:45:00Z" },
  { id: "ap_003", agentName: "Recepção", conversationTitle: "Solicitação de exame", contactName: "Camila Souza", reason: "Compartilhamento de protocolo interno.", preview: "Envio em anexo o protocolo de preparo para o exame solicitado.", status: "approved", requestedAt: "2026-06-01T17:30:00Z" },
  { id: "ap_004", agentName: "Compliance", conversationTitle: "Mensagem fora do horário", contactName: "Rodrigo Alves", reason: "Mensagem enviada fora do horário comercial.", preview: "Boa noite! Recebemos sua solicitação e retornaremos amanhã.", status: "rejected", requestedAt: "2026-05-31T22:10:00Z" },
];

export const approvalService = {
  async list(): Promise<Approval[]> {
    if (USE_MOCKS) return mockDelay([...mocks]);
    return apiFetch<Approval[]>("/approvals");
  },
  async decide(id: string, decision: "approved" | "rejected"): Promise<Approval> {
    if (USE_MOCKS) {
      const i = mocks.findIndex((a) => a.id === id);
      if (i >= 0) mocks[i] = { ...mocks[i], status: decision };
      return mockDelay(mocks[i]);
    }
    return apiFetch<Approval>(`/approvals/${id}`, { method: "POST", body: { decision } });
  },
};
