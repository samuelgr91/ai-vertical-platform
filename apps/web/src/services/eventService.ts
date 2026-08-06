import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface CalendarEvent {
  id: string;
  title: string;
  type: string;
  startsAt: string;
  endsAt: string | null;
  status: "scheduled" | "reserved" | "done" | "cancelled" | "no_show";
  version?: number;
  contactId?: string | null;
  contactName: string | null;
  contactPhone: string | null;
  professionalId?: string | null;
  professionalName: string | null;
  notes: string | null;
  googleEventId?: string | null;
  googleLink?: string | null;
  calendarSyncStatus?:
    | "NOT_REQUIRED"
    | "PENDING"
    | "RETRY_PENDING"
    | "SYNCED"
    | "CONFLICT"
    | "FAILED";
  calendarSyncVersion?: number;
  calendarSyncedVersion?: number;
  source?: "platform" | "google_external";
  readOnly?: boolean;
  blocking?: boolean;
  privateEvent?: boolean;
  allDay?: boolean;
  cancellationSource?: string | null;
  cancellationReason?: string | null;
  cancellationRecordedAt?: string | null;
  calendarNotices?: Array<{
    type: "MANUAL_CANCELLATION" | "MANUAL_RESCHEDULE";
    previousStartsAt: string | null;
    newStartsAt: string | null;
    reasonCode: string;
    occurredAt: string;
  }>;
}

export interface CreateEventInput {
  title: string;
  type?: string;
  startsAt: string;
  endsAt?: string;
  contactId?: string;
  professionalId?: string;
  notes?: string;
}

const mocks: CalendarEvent[] = [
  {
    id: "ev_001",
    title: "Consulta inicial — Marcos",
    type: "consulta",
    startsAt: "2026-06-05T09:00:00Z",
    endsAt: "2026-06-05T09:30:00Z",
    status: "scheduled",
    contactName: "Marcos Pereira",
    contactPhone: "+55 11 99999-0001",
    professionalName: "Dra. Helena",
    notes: null,
  },
  {
    id: "ev_002",
    title: "Retorno pós-cirurgia — Beatriz",
    type: "retorno",
    startsAt: "2026-06-05T10:00:00Z",
    endsAt: "2026-06-05T10:30:00Z",
    status: "scheduled",
    contactName: "Beatriz Lima",
    contactPhone: "+55 11 99999-0002",
    professionalName: "Dr. Júlio",
    notes: "Revisar exames pré-operatórios",
  },
  {
    id: "ev_003",
    title: "Exame de rotina — Camila",
    type: "exame",
    startsAt: "2026-06-05T14:00:00Z",
    endsAt: null,
    status: "done",
    contactName: "Camila Souza",
    contactPhone: "+55 11 99999-0004",
    professionalName: null,
    notes: null,
  },
  {
    id: "ev_004",
    title: "Consulta — Felipe Castro",
    type: "consulta",
    startsAt: "2026-06-06T08:30:00Z",
    endsAt: "2026-06-06T09:00:00Z",
    status: "scheduled",
    contactName: "Felipe Castro",
    contactPhone: "+55 11 99999-0005",
    professionalName: "Dra. Helena",
    notes: null,
  },
  {
    id: "ev_005",
    title: "Reunião equipe",
    type: "reunião",
    startsAt: "2026-06-06T12:00:00Z",
    endsAt: "2026-06-06T13:00:00Z",
    status: "scheduled",
    contactName: null,
    contactPhone: null,
    professionalName: null,
    notes: "Alinhamento semanal",
  },
];

export const eventService = {
  async list(from?: string, to?: string, reconcile = false): Promise<CalendarEvent[]> {
    if (USE_MOCKS) return mockDelay([...mocks]);
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (reconcile) params.set("reconcile", "true");
    const qs = params.toString();
    return apiFetch<CalendarEvent[]>(`/events${qs ? `?${qs}` : ""}`);
  },

  async create(input: CreateEventInput): Promise<CalendarEvent> {
    if (USE_MOCKS) {
      const ev: CalendarEvent = {
        id: `ev_${Date.now()}`,
        title: input.title,
        type: input.type ?? "consulta",
        startsAt: input.startsAt,
        endsAt: input.endsAt ?? null,
        status: "scheduled",
        contactName: null,
        contactPhone: null,
        professionalName: null,
        notes: input.notes ?? null,
      };
      mocks.unshift(ev);
      return mockDelay(ev);
    }
    return apiFetch<CalendarEvent>("/events", { method: "POST", body: input });
  },

  async updateStatus(id: string, status: CalendarEvent["status"]): Promise<CalendarEvent> {
    if (USE_MOCKS) {
      const ev = mocks.find((e) => e.id === id);
      if (ev) ev.status = status;
      return mockDelay(ev!);
    }
    return apiFetch<CalendarEvent>(`/events/${id}`, { method: "PATCH", body: { status } });
  },

  async remove(id: string): Promise<void> {
    if (USE_MOCKS) {
      const idx = mocks.findIndex((e) => e.id === id);
      if (idx !== -1) mocks.splice(idx, 1);
      return mockDelay(undefined);
    }
    await apiFetch<{ id: string }>(`/events/${id}`, { method: "DELETE" });
  },
};
