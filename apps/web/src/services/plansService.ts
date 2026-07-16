import { apiFetch, USE_MOCKS, mockDelay } from "./api";

export interface AgentTemplate {
  id: string;
  slug: string;
  name: string;
  description: string;
  vertical: string;
  requiredPlan: "SOLO" | "CLINIC" | "ENTERPRISE";
  isActive: boolean;
}

export interface TenantAgent {
  id: string;
  tenantId: string;
  templateId: string;
  isEnabled: boolean;
  activatedAt: string;
  template: AgentTemplate;
}

const PLAN_LABELS: Record<string, string> = {
  SOLO: "Solo",
  CLINIC: "Clínica",
  ENTERPRISE: "Enterprise",
};

const PLAN_ORDER: Record<string, number> = {
  SOLO: 1,
  CLINIC: 2,
  ENTERPRISE: 3,
};

export { PLAN_LABELS, PLAN_ORDER };

const mockTemplates: AgentTemplate[] = [
  {
    id: "t1",
    slug: "COPILOTO_CONSULTA",
    name: "Copiloto de Consulta",
    description: "Gera prontuário SOAP, CID-10, rascunho de receita e orientações ao paciente.",
    vertical: "HEALTHCARE",
    requiredPlan: "SOLO",
    isActive: true,
  },
  {
    id: "t2",
    slug: "RECEPCIONISTA_VIRTUAL",
    name: "Recepcionista Virtual",
    description: "Agendamento, confirmação e triagem de pacientes.",
    vertical: "HEALTHCARE",
    requiredPlan: "CLINIC",
    isActive: true,
  },
  {
    id: "t3",
    slug: "ANAMNESE_PRE_CONSULTA",
    name: "Anamnese Pré-Consulta",
    description: "Coleta estruturada de histórico médico antes da consulta.",
    vertical: "HEALTHCARE",
    requiredPlan: "CLINIC",
    isActive: true,
  },
  {
    id: "t4",
    slug: "FOLLOWUP_POS_CONSULTA",
    name: "Follow-up Pós-Consulta",
    description: "Mensagens de acompanhamento e lembretes de medicação.",
    vertical: "HEALTHCARE",
    requiredPlan: "CLINIC",
    isActive: true,
  },
  {
    id: "t5",
    slug: "AGENTE_FATURAMENTO",
    name: "Agente de Faturamento",
    description: "Faturamento TUSS, glosas e relatórios para convênios.",
    vertical: "HEALTHCARE",
    requiredPlan: "ENTERPRISE",
    isActive: true,
  },
  {
    id: "t6",
    slug: "AGENTE_COMPLIANCE",
    name: "Agente de Compliance",
    description: "Revisão de respostas sensíveis e conformidade CFM/LGPD.",
    vertical: "HEALTHCARE",
    requiredPlan: "ENTERPRISE",
    isActive: true,
  },
];

export const plansService = {
  async getTemplates(): Promise<AgentTemplate[]> {
    if (USE_MOCKS) return mockDelay([...mockTemplates]);
    return apiFetch<AgentTemplate[]>("/plans/templates");
  },

  async getMyAgents(): Promise<TenantAgent[]> {
    if (USE_MOCKS)
      return mockDelay([
        {
          id: "ta1",
          tenantId: "t1",
          templateId: "t1",
          isEnabled: true,
          activatedAt: new Date().toISOString(),
          template: mockTemplates[0],
        },
      ]);
    return apiFetch<TenantAgent[]>("/plans/my-agents");
  },

  async activate(slug: string): Promise<{ message: string }> {
    if (USE_MOCKS) return mockDelay({ message: "Agente ativado com sucesso." });
    return apiFetch<{ message: string }>(`/plans/activate/${slug}`, { method: "POST" });
  },
};
