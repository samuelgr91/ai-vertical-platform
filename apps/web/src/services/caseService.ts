import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export type CaseStatus = "open" | "in_progress" | "waiting" | "closed";

export interface CaseRecord {
  id: string;
  title: string;
  contactName: string;
  status: CaseStatus;
  assignee: string;
  updatedAt: string;
  priority: "low" | "medium" | "high";
}

const mocks: CaseRecord[] = [
  { id: "ca_001", title: "Retorno pós-procedimento — Marcos", contactName: "Marcos Pereira", status: "in_progress", assignee: "Dra. Helena", updatedAt: "2026-06-02T09:30:00Z", priority: "high" },
  { id: "ca_002", title: "Agendamento avaliação inicial", contactName: "Beatriz Lima", status: "open", assignee: "Recepção", updatedAt: "2026-06-02T08:15:00Z", priority: "medium" },
  { id: "ca_003", title: "Solicitação de exame", contactName: "Camila Souza", status: "waiting", assignee: "Dr. Júlio", updatedAt: "2026-06-01T17:45:00Z", priority: "medium" },
  { id: "ca_004", title: "Confirmação de cirurgia", contactName: "Felipe Castro", status: "in_progress", assignee: "Dra. Helena", updatedAt: "2026-06-01T11:20:00Z", priority: "high" },
  { id: "ca_005", title: "Onboarding novo paciente", contactName: "Rodrigo Alves", status: "open", assignee: "Recepção", updatedAt: "2026-05-31T16:00:00Z", priority: "low" },
  { id: "ca_006", title: "Follow-up tratamento concluído", contactName: "Ana Beatriz", status: "closed", assignee: "Dra. Helena", updatedAt: "2026-05-30T10:00:00Z", priority: "low" },
];

export interface CreateCaseInput {
  title: string;
  priority?: "low" | "medium" | "high";
  assignee?: string;
  contactId?: string;
}

export const caseService = {
  async list(): Promise<CaseRecord[]> {
    if (USE_MOCKS) return mockDelay([...mocks]);
    return apiFetch<CaseRecord[]>("/cases");
  },

  async create(input: CreateCaseInput): Promise<CaseRecord> {
    if (USE_MOCKS) {
      const c: CaseRecord = {
        id: `ca_${Date.now()}`,
        title: input.title,
        contactName: "",
        status: "open",
        assignee: input.assignee ?? "Recepção",
        updatedAt: new Date().toISOString(),
        priority: input.priority ?? "medium",
      };
      mocks.unshift(c);
      return mockDelay(c);
    }
    return apiFetch<CaseRecord>("/cases", { method: "POST", body: input });
  },

  async updateStatus(id: string, status: CaseStatus): Promise<CaseRecord> {
    if (USE_MOCKS) {
      const c = mocks.find((m) => m.id === id);
      if (c) { c.status = status; c.updatedAt = new Date().toISOString(); }
      return mockDelay(c!);
    }
    return apiFetch<CaseRecord>(`/cases/${id}`, { method: "PATCH", body: { status } });
  },
};
