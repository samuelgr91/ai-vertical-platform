import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface Agent {
  id: string;
  name: string;
  type: string;
  status: "active" | "paused" | "draft";
  vertical: string;
  description: string;
  allowedTools: string[];
  forbiddenActions: string[];
  approvalRequired: boolean;
  runs24h: number;
  successRate: number;
}

export interface AgentRun {
  id: string;
  agentId: string;
  agentName: string;
  status: "completed" | "failed" | "awaiting_approval" | "running";
  input: string;
  output?: string | null;
  tokensUsed?: number | null;
  latencyMs?: number | null;
  createdAt: string;
}

export interface CreateAgentInput {
  name: string;
  agentType: string;
  description?: string;
  instructions?: string;
  allowedTools?: string[];
  forbiddenActions?: string[];
  approvalRequired?: boolean;
}

const mocks: Agent[] = [
  { id: "a_001", name: "Recepção", type: "atendimento", status: "active", vertical: "healthcare", description: "Recebe pacientes, classifica intenção e busca informações na base de conhecimento.", allowedTools: ["rag_search", "get_documents"], forbiddenActions: ["diagnose", "prescribe"], approvalRequired: false, runs24h: 142, successRate: 0.96 },
  { id: "a_002", name: "Pré-consulta", type: "documentação", status: "active", vertical: "healthcare", description: "Coleta anamnese e prepara informações para o profissional.", allowedTools: ["rag_search", "get_documents"], forbiddenActions: ["diagnose"], approvalRequired: true, runs24h: 53, successRate: 0.92 },
  { id: "a_003", name: "Follow-up", type: "follow-up", status: "paused", vertical: "healthcare", description: "Envia mensagens de acompanhamento pós-consulta.", allowedTools: ["rag_search"], forbiddenActions: ["prescribe"], approvalRequired: true, runs24h: 0, successRate: 0.94 },
  { id: "a_004", name: "Compliance", type: "compliance", status: "active", vertical: "healthcare", description: "Revisa respostas sensíveis antes do envio.", allowedTools: ["rag_search", "get_documents"], forbiddenActions: [], approvalRequired: false, runs24h: 31, successRate: 1 },
];

const mockRuns: AgentRun[] = [
  { id: "r_001", agentId: "a_001", agentName: "Recepção", status: "completed", input: "Horários disponíveis para consulta", output: "Temos disponibilidade às 14h e 16h30 amanhã.", tokensUsed: 412, latencyMs: 820, createdAt: "2026-06-05T09:01:00Z" },
  { id: "r_002", agentId: "a_002", agentName: "Pré-consulta", status: "awaiting_approval", input: "Paciente relata dor abdominal há 3 dias", output: "Recomendo exame de sangue e ultrassom.", tokensUsed: 638, latencyMs: 1240, createdAt: "2026-06-05T08:45:00Z" },
  { id: "r_003", agentId: "a_001", agentName: "Recepção", status: "completed", input: "Como remarcar consulta?", output: "Você pode remarcar pelo WhatsApp ou app da clínica.", tokensUsed: 280, latencyMs: 610, createdAt: "2026-06-05T08:30:00Z" },
  { id: "r_004", agentId: "a_004", agentName: "Compliance", status: "failed", input: "Enviar resultado de exame", output: null, tokensUsed: null, latencyMs: null, createdAt: "2026-06-05T08:10:00Z" },
  { id: "r_005", agentId: "a_002", agentName: "Pré-consulta", status: "completed", input: "Histórico de alergias do paciente", output: "Paciente possui alergia a Dipirona e látex.", tokensUsed: 521, latencyMs: 940, createdAt: "2026-06-05T07:55:00Z" },
  { id: "r_006", agentId: "a_001", agentName: "Recepção", status: "completed", input: "Qual o convênio aceito?", output: "Aceitamos Amil, Unimed, Bradesco Saúde e SulAmérica.", tokensUsed: 305, latencyMs: 700, createdAt: "2026-06-05T07:40:00Z" },
];

export const agentService = {
  async list(): Promise<Agent[]> {
    if (USE_MOCKS) return mockDelay([...mocks]);
    return apiFetch<Agent[]>("/agents");
  },

  async create(dto: CreateAgentInput): Promise<Agent> {
    if (USE_MOCKS) {
      const a: Agent = {
        id: `a_${Date.now()}`,
        name: dto.name,
        type: dto.agentType,
        status: "active",
        vertical: "healthcare",
        description: dto.description ?? "",
        allowedTools: dto.allowedTools ?? [],
        forbiddenActions: dto.forbiddenActions ?? [],
        approvalRequired: dto.approvalRequired ?? false,
        runs24h: 0,
        successRate: 1,
      };
      mocks.push(a);
      return mockDelay(a, 400);
    }
    return apiFetch<Agent>("/agents", { method: "POST", body: dto });
  },

  async update(id: string, patch: Partial<Agent>): Promise<Agent> {
    if (USE_MOCKS) {
      const i = mocks.findIndex((a) => a.id === id);
      if (i >= 0) mocks[i] = { ...mocks[i], ...patch };
      return mockDelay(mocks[i]);
    }
    return apiFetch<Agent>(`/agents/${id}`, { method: "PATCH", body: patch });
  },

  async getRuns(agentId?: string): Promise<AgentRun[]> {
    if (USE_MOCKS) {
      const filtered = agentId ? mockRuns.filter((r) => r.agentId === agentId) : mockRuns;
      return mockDelay([...filtered]);
    }
    const qs = agentId ? `?agentId=${agentId}` : "";
    return apiFetch<AgentRun[]>(`/agents/runs${qs}`);
  },

  async triggerRun(agentId: string, input: string): Promise<AgentRun> {
    if (USE_MOCKS) {
      const agent = mocks.find((a) => a.id === agentId);
      const run: AgentRun = {
        id: `r_${Date.now()}`,
        agentId,
        agentName: agent?.name ?? "Agente",
        status: "completed",
        input,
        output: `Resultado simulado para: "${input}".`,
        tokensUsed: Math.floor(Math.random() * 500) + 200,
        latencyMs: Math.floor(Math.random() * 800) + 400,
        createdAt: new Date().toISOString(),
      };
      mockRuns.unshift(run);
      return mockDelay(run, 1200);
    }
    return apiFetch<AgentRun>(`/agents/${agentId}/run`, { method: "POST", body: { input } });
  },
};
