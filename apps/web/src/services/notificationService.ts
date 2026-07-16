import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface Notification {
  id: string;
  type: "approval_requested" | "agent_completed" | "agent_failed" | string;
  title: string;
  body: string;
  read: boolean;
  createdAt: string;
}

const mocks: Notification[] = [
  { id: "n_001", type: "approval_requested", title: "Aprovação solicitada", body: "Agente Pré-consulta requer revisão humana antes do envio.", read: false, createdAt: new Date(Date.now() - 120_000).toISOString() },
  { id: "n_002", type: "agent_completed", title: "Agente concluiu", body: "Agente Recepção finalizou a execução com sucesso.", read: false, createdAt: new Date(Date.now() - 600_000).toISOString() },
  { id: "n_003", type: "agent_completed", title: "Agente concluiu", body: "Agente Follow-up finalizou a execução com sucesso.", read: true, createdAt: new Date(Date.now() - 3_600_000).toISOString() },
];

export const notificationService = {
  async list(): Promise<Notification[]> {
    if (USE_MOCKS) return mockDelay([...mocks]);
    return apiFetch<Notification[]>("/notifications");
  },

  async unreadCount(): Promise<number> {
    if (USE_MOCKS) return mockDelay(mocks.filter((n) => !n.read).length);
    const res = await apiFetch<{ count: number }>("/notifications/count");
    return res.count;
  },

  async markRead(id: string): Promise<void> {
    if (USE_MOCKS) {
      const n = mocks.find((m) => m.id === id);
      if (n) n.read = true;
      return mockDelay(undefined);
    }
    await apiFetch(`/notifications/${id}/read`, { method: "PATCH" });
  },

  async markAllRead(): Promise<void> {
    if (USE_MOCKS) {
      mocks.forEach((n) => (n.read = true));
      return mockDelay(undefined);
    }
    await apiFetch("/notifications/read-all", { method: "PATCH" });
  },
};
