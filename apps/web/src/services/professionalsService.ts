import { apiFetch } from "./api";

export interface WorkingInterval {
  start: string;
  end: string;
}
export type WorkingHours = Record<string, WorkingInterval[]>;

export interface Professional {
  id: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  specialty?: string | null;
  crm?: string | null;
  bio?: string | null;
  metadata?: Record<string, unknown>;
  workingHours: WorkingHours;
  slotDurationMins: number;
}

export interface ProfessionalCalendarStatus {
  connected: boolean;
  calendarId: string | null;
  calendarName: string | null;
  connectedEmail: string | null;
  connectedAt: string | null;
  disconnectedAt?: string | null;
  disconnectedReason?: string | null;
  syncStatus?: string | null;
  lastSyncedAt?: string | null;
  watchExpiresAt?: string | null;
  syncHealthy?: boolean;
}

export interface UpdateProfessionalDto {
  name?: string;
  email?: string;
  phone?: string;
  specialty?: string;
  crm?: string;
  bio?: string;
  workingHours?: WorkingHours;
  slotDurationMins?: number;
}

export const professionalsService = {
  async getCalendarConnectUrl(professionalId: string): Promise<string> {
    const response = await apiFetch<{ url: string }>(
      `/calendar/google/connect-url/professional/${professionalId}`,
    );
    return response.url;
  },
  async list(specialty?: string): Promise<Professional[]> {
    const qs = specialty ? `?specialty=${encodeURIComponent(specialty)}` : "";
    return apiFetch<Professional[]>(`/professionals${qs}`);
  },

  async update(professionalId: string, dto: UpdateProfessionalDto): Promise<Professional> {
    return apiFetch<Professional>(`/professionals/${professionalId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(dto),
    });
  },

  async getCalendarStatus(professionalId: string): Promise<ProfessionalCalendarStatus> {
    return apiFetch<ProfessionalCalendarStatus>(
      `/calendar/google/professional/${professionalId}/status`,
    );
  },

  async listCalendars(
    professionalId: string,
  ): Promise<{ id: string; name: string; primary: boolean }[]> {
    return apiFetch(`/calendar/google/professional/${professionalId}/calendars`);
  },

  async selectCalendar(
    professionalId: string,
    calendarId: string,
    calendarName: string,
  ): Promise<void> {
    await apiFetch(
      `/calendar/google/professional/${professionalId}/select?calendarId=${encodeURIComponent(calendarId)}&calendarName=${encodeURIComponent(calendarName)}`,
    );
  },

  async disconnectCalendar(professionalId: string): Promise<void> {
    await apiFetch(`/calendar/google/professional/${professionalId}/disconnect`, {
      method: "DELETE",
    });
  },
};
