import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface DashboardMetrics {
  contacts: number;
  openCases: number;
  documentsIndexed: number;
  conversations24h: number;
  pendingApprovals: number;
  aiCostUsd: number;
  avgLatencyMs: number;
  successRate: number | null;
  noShowRate: number;
}

export interface ActivityItem {
  id: string;
  kind: "case" | "document" | "approval" | "message";
  title: string;
  description: string;
  timestamp: string;
}

const mockMetrics: DashboardMetrics = {
  contacts: 1248,
  openCases: 37,
  documentsIndexed: 184,
  conversations24h: 312,
  pendingApprovals: 4,
  aiCostUsd: 42.18,
  avgLatencyMs: 920,
  successRate: 0.96,
  noShowRate: 0.17,
};

const mockActivity: ActivityItem[] = [
  {
    id: "ev_1",
    kind: "approval",
    title: "Aprovação solicitada",
    description: "Agente Pré-consulta pediu revisão de resposta clínica.",
    timestamp: "2026-06-02T09:01:00Z",
  },
  {
    id: "ev_2",
    kind: "document",
    title: "Documento indexado",
    description: "Protocolo pós-operatório.pdf — 38 chunks gerados.",
    timestamp: "2026-06-02T08:45:00Z",
  },
  {
    id: "ev_3",
    kind: "message",
    title: "Conversa iniciada",
    description: "Marcos Pereira via WhatsApp.",
    timestamp: "2026-06-02T08:30:00Z",
  },
  {
    id: "ev_4",
    kind: "case",
    title: "Caso atualizado",
    description: "Confirmação de cirurgia movido para In Progress.",
    timestamp: "2026-06-02T08:00:00Z",
  },
  {
    id: "ev_5",
    kind: "message",
    title: "Resposta enviada",
    description: "Agente Agenda confirmou horário com Beatriz Lima.",
    timestamp: "2026-06-02T07:50:00Z",
  },
];

export interface ChartData {
  conversationsByDay: { day: string; conversas: number }[];
  agentRunsByDay: { day: string; concluídos: number; pendentes: number; falhos: number }[];
  casesByStatus: { status: string; total: number }[];
}

const mockCharts: ChartData = {
  conversationsByDay: [
    { day: "30 mai", conversas: 18 },
    { day: "31 mai", conversas: 24 },
    { day: "01 jun", conversas: 31 },
    { day: "02 jun", conversas: 22 },
    { day: "03 jun", conversas: 28 },
    { day: "04 jun", conversas: 35 },
    { day: "05 jun", conversas: 19 },
  ],
  agentRunsByDay: [
    { day: "30 mai", concluídos: 12, pendentes: 2, falhos: 1 },
    { day: "31 mai", concluídos: 18, pendentes: 3, falhos: 0 },
    { day: "01 jun", concluídos: 21, pendentes: 4, falhos: 2 },
    { day: "02 jun", concluídos: 15, pendentes: 1, falhos: 0 },
    { day: "03 jun", concluídos: 20, pendentes: 5, falhos: 1 },
    { day: "04 jun", concluídos: 25, pendentes: 2, falhos: 0 },
    { day: "05 jun", concluídos: 14, pendentes: 3, falhos: 1 },
  ],
  casesByStatus: [
    { status: "Aberto", total: 12 },
    { status: "Em andamento", total: 8 },
    { status: "Aguardando", total: 5 },
    { status: "Concluído", total: 22 },
  ],
};

export const dashboardService = {
  async getMetrics(): Promise<DashboardMetrics> {
    if (USE_MOCKS) return mockDelay({ ...mockMetrics });
    return apiFetch<DashboardMetrics>("/dashboard/metrics");
  },
  async getActivity(): Promise<ActivityItem[]> {
    if (USE_MOCKS) return mockDelay([...mockActivity]);
    return apiFetch<ActivityItem[]>("/dashboard/activity");
  },
  async getCharts(): Promise<ChartData> {
    if (USE_MOCKS) return mockDelay({ ...mockCharts });
    return apiFetch<ChartData>("/dashboard/charts");
  },
};
