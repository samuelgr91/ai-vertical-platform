import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface ReportSummary {
  contacts: number;
  cases: number;
  conversations: number;
  documents: number;
  agentRuns: number;
  completedRuns: number;
  successRate: number | null;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface AgentUsageRow {
  agentId: string;
  agentName: string;
  agentType: string;
  totalRuns: number;
  completed: number;
  failed: number;
  awaiting: number;
  successRate: number | null;
  totalTokens: number;
  estimatedCostUsd: number;
  avgLatencyMs: number | null;
}

const mockSummary: ReportSummary = {
  contacts: 42,
  cases: 18,
  conversations: 87,
  documents: 11,
  agentRuns: 312,
  completedRuns: 298,
  successRate: 96,
  totalTokens: 140600,
  estimatedCostUsd: 42.18,
};

const mockUsage: AgentUsageRow[] = [
  {
    agentId: "a_001",
    agentName: "Recepção",
    agentType: "atendimento",
    totalRuns: 142,
    completed: 136,
    failed: 2,
    awaiting: 4,
    successRate: 96,
    totalTokens: 58500,
    estimatedCostUsd: 17.55,
    avgLatencyMs: 820,
  },
  {
    agentId: "a_002",
    agentName: "Pré-consulta",
    agentType: "documentação",
    totalRuns: 53,
    completed: 49,
    failed: 1,
    awaiting: 3,
    successRate: 92,
    totalTokens: 31200,
    estimatedCostUsd: 9.36,
    avgLatencyMs: 1240,
  },
  {
    agentId: "a_004",
    agentName: "Compliance",
    agentType: "compliance",
    totalRuns: 31,
    completed: 31,
    failed: 0,
    awaiting: 0,
    successRate: 100,
    totalTokens: 12400,
    estimatedCostUsd: 3.72,
    avgLatencyMs: 610,
  },
  {
    agentId: "a_003",
    agentName: "Follow-up",
    agentType: "follow-up",
    totalRuns: 0,
    completed: 0,
    failed: 0,
    awaiting: 0,
    successRate: null,
    totalTokens: 0,
    estimatedCostUsd: 0,
    avgLatencyMs: null,
  },
];

function buildQs(from: string, to: string) {
  return `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
}

export const reportService = {
  async getSummary(from: string, to: string): Promise<ReportSummary> {
    if (USE_MOCKS) return mockDelay({ ...mockSummary });
    return apiFetch<ReportSummary>(`/reports/summary${buildQs(from, to)}`);
  },

  async getAiUsage(from: string, to: string): Promise<AgentUsageRow[]> {
    if (USE_MOCKS) return mockDelay([...mockUsage]);
    return apiFetch<AgentUsageRow[]>(`/reports/ai-usage${buildQs(from, to)}`);
  },

  exportCsv(rows: Record<string, unknown>[], filename: string) {
    if (rows.length === 0) return;
    const headers = Object.keys(rows[0]);
    const lines = [
      headers.join(","),
      ...rows.map((r) =>
        headers
          .map((h) => {
            const val = r[h] ?? "";
            const str = String(val);
            return str.includes(",") || str.includes('"') ? `"${str.replace(/"/g, '""')}"` : str;
          })
          .join(","),
      ),
    ];
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  },
};
