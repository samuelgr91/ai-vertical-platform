import { USE_MOCKS, apiFetch, mockDelay } from "./api";
import type { Vertical } from "./authService";

export interface WhatsAppConfig {
  enabled: boolean;
  phoneNumberId: string;
  wabaId: string;
  apiToken: string;
  verifyToken: string;
  remindersEnabled?: boolean;
  allowedPhones?: string[]; // whitelist — empty/absent = all numbers allowed
}

export type CalendarProvider = "internal" | "google";

export interface GoogleCalendarStatus {
  connected: boolean;
  calendarId: string | null;
  calendarName: string | null;
  connectedAt: string | null;
  connectedEmail: string | null;
  syncStatus?: string | null;
  lastSyncedAt?: string | null;
  watchExpiresAt?: string | null;
  syncHealthy?: boolean;
}

export interface TenantSettings {
  id: string;
  name: string;
  slug: string;
  vertical: Vertical;
  toneOfVoice: string;
  businessHours: string;
  approvalThreshold: "low" | "medium" | "high";
  enabledChannels: { whatsapp: boolean; email: boolean; calendar: boolean };
  whatsappConfig: WhatsAppConfig;
  calendarProvider?: CalendarProvider;
  googleCalendarStatus?: GoogleCalendarStatus;
}

export interface VerticalPack {
  vertical: Vertical;
  label: string;
  description: string;
  agents: string[];
  documentTypes: string[];
  safetyRules: string[];
}

const mockTenant: TenantSettings = {
  id: "t_001",
  name: "Clínica Viver",
  slug: "clinica-viver",
  vertical: "healthcare",
  toneOfVoice: "Cordial, claro e empático. Tratar pacientes pelo primeiro nome.",
  businessHours: "Seg–Sex 08:00–18:00, Sáb 08:00–12:00",
  approvalThreshold: "high",
  enabledChannels: { whatsapp: true, email: true, calendar: true },
  whatsappConfig: {
    enabled: false,
    phoneNumberId: "",
    wabaId: "",
    apiToken: "",
    verifyToken: "",
  },
};

const mockPacks: VerticalPack[] = [
  {
    vertical: "healthcare",
    label: "Healthcare",
    description: "Recepção, agenda, pré-consulta, documentação clínica e follow-up.",
    agents: ["Recepção", "Pré-consulta", "Follow-up", "Compliance"],
    documentTypes: ["Anamnese", "Protocolo", "Termo", "Exame", "Orientação"],
    safetyRules: [
      "Não diagnosticar",
      "Não prescrever",
      "Não interpretar exame autonomamente",
      "Aprovação humana para resposta clínica",
    ],
  },
  {
    vertical: "legal",
    label: "Legal",
    description: "Triagem jurídica, contratos, prazos e andamentos.",
    agents: ["Triagem", "Contratos", "Prazos", "Compliance"],
    documentTypes: ["Procuração", "Petição", "Contrato", "Parecer"],
    safetyRules: [
      "Não garantir resultado",
      "Não inventar jurisprudência",
      "Exigir revisão de advogado",
    ],
  },
  {
    vertical: "accounting",
    label: "Accounting",
    description: "Obrigações, documentos fiscais e calendário tributário.",
    agents: ["Atendimento", "Obrigações", "Documentos"],
    documentTypes: ["Nota", "Guia", "Relatório"],
    safetyRules: ["Não emitir parecer fiscal sem revisão", "Não acessar dados sem permissão"],
  },
  {
    vertical: "real_estate",
    label: "Real Estate",
    description: "Captação, visitas e documentação imobiliária.",
    agents: ["Atendimento", "Agenda de visitas", "Documentos"],
    documentTypes: ["Proposta", "Contrato", "Vistoria"],
    safetyRules: [
      "Não negociar valor sem aprovação",
      "Não comprometer disponibilidade sem confirmar",
    ],
  },
  {
    vertical: "education",
    label: "Education",
    description: "Matrículas, comunicação com alunos/responsáveis e materiais.",
    agents: ["Atendimento", "Matrículas", "Acadêmico"],
    documentTypes: ["Matrícula", "Boletim", "Comunicado"],
    safetyRules: ["Proteger dados de menores", "Não divulgar nota sem autorização"],
  },
];

export const tenantService = {
  async getGoogleConnectUrl(): Promise<string> {
    const response = await apiFetch<{ url: string }>("/calendar/google/connect-url");
    return response.url;
  },
  async getSettings(): Promise<TenantSettings> {
    if (USE_MOCKS) return mockDelay({ ...mockTenant });
    return apiFetch<TenantSettings>("/tenant/settings");
  },
  async updateSettings(patch: Partial<TenantSettings>): Promise<TenantSettings> {
    if (USE_MOCKS) {
      Object.assign(mockTenant, patch);
      return mockDelay({ ...mockTenant }, 500);
    }
    return apiFetch<TenantSettings>("/tenant/settings", { method: "PATCH", body: patch });
  },
  async listPacks(): Promise<VerticalPack[]> {
    if (USE_MOCKS) return mockDelay([...mockPacks]);
    return apiFetch<VerticalPack[]>("/vertical-packs");
  },
  async getCalendarStatus(): Promise<{ provider: CalendarProvider; google: GoogleCalendarStatus }> {
    return apiFetch("/calendar/status");
  },
  async setCalendarProvider(provider: CalendarProvider): Promise<void> {
    await apiFetch("/calendar/provider?provider=" + provider);
  },
  async listGoogleCalendars(): Promise<{ id: string; name: string; primary: boolean }[]> {
    return apiFetch("/calendar/google/calendars");
  },
  async selectGoogleCalendar(calendarId: string, calendarName: string): Promise<void> {
    await apiFetch(
      `/calendar/google/select?calendarId=${encodeURIComponent(calendarId)}&calendarName=${encodeURIComponent(calendarName)}`,
    );
  },
  async disconnectGoogle(): Promise<void> {
    await apiFetch("/calendar/google/disconnect", { method: "DELETE" });
  },
};
