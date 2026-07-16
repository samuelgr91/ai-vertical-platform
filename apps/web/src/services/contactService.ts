import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface ContactProfile {
  contact: Contact;
  cases: { id: string; title: string; status: string; priority: string; updatedAt: string }[];
  events: { id: string; title: string; type: string; startsAt: string; status: string }[];
  conversations: { id: string; channel: string; status: string; messageCount: number; updatedAt: string }[];
  documents: { id: string; title: string; documentType: string; status: string; createdAt: string }[];
}

export interface Contact {
  id: string;
  name: string;
  email: string;
  phone: string;
  documentNumber: string;
  tags: string[];
  createdAt: string;
  lastInteractionAt: string | null;
}

const mocks: Contact[] = [
  { id: "c_001", name: "Marcos Pereira", email: "marcos@example.com", phone: "+55 11 99999-0001", documentNumber: "123.456.789-00", tags: ["paciente", "ativo"], createdAt: "2025-01-12T10:00:00Z", lastInteractionAt: "2026-05-29T14:20:00Z" },
  { id: "c_002", name: "Beatriz Lima", email: "beatriz@example.com", phone: "+55 11 99999-0002", documentNumber: "234.567.890-11", tags: ["paciente"], createdAt: "2025-02-04T10:00:00Z", lastInteractionAt: "2026-05-30T09:10:00Z" },
  { id: "c_003", name: "Rodrigo Alves", email: "rodrigo@example.com", phone: "+55 11 99999-0003", documentNumber: "345.678.901-22", tags: ["lead"], createdAt: "2025-03-21T10:00:00Z", lastInteractionAt: null },
  { id: "c_004", name: "Camila Souza", email: "camila@example.com", phone: "+55 11 99999-0004", documentNumber: "456.789.012-33", tags: ["paciente", "vip"], createdAt: "2025-04-15T10:00:00Z", lastInteractionAt: "2026-06-01T18:00:00Z" },
  { id: "c_005", name: "Felipe Castro", email: "felipe@example.com", phone: "+55 11 99999-0005", documentNumber: "567.890.123-44", tags: ["paciente"], createdAt: "2025-05-30T10:00:00Z", lastInteractionAt: "2026-05-28T11:45:00Z" },
];

export const contactService = {
  async list(): Promise<Contact[]> {
    if (USE_MOCKS) return mockDelay([...mocks]);
    return apiFetch<Contact[]>("/contacts");
  },
  async get(id: string): Promise<Contact | null> {
    if (USE_MOCKS) return mockDelay(mocks.find((c) => c.id === id) ?? null);
    return apiFetch<Contact>(`/contacts/${id}`);
  },
  async getProfile(id: string): Promise<ContactProfile> {
    if (USE_MOCKS) {
      const contact = mocks.find((c) => c.id === id) ?? mocks[0];
      return mockDelay({
        contact,
        cases: [{ id: "ca_001", title: "Retorno pós-procedimento", status: "in_progress", priority: "high", updatedAt: new Date().toISOString() }],
        events: [{ id: "ev_001", title: "Consulta de retorno", type: "retorno", startsAt: new Date(Date.now() + 86_400_000).toISOString(), status: "scheduled" }],
        conversations: [{ id: "cv_001", channel: "web", status: "open", messageCount: 5, updatedAt: new Date().toISOString() }],
        documents: [{ id: "doc_001", title: "Anamnese inicial", documentType: "Anamnese", status: "processed", createdAt: new Date().toISOString() }],
      });
    }
    return apiFetch<ContactProfile>(`/contacts/${id}/profile`);
  },

  async create(input: Omit<Contact, "id" | "createdAt" | "lastInteractionAt">): Promise<Contact> {
    if (USE_MOCKS) {
      const created: Contact = { ...input, id: `c_${Date.now()}`, createdAt: new Date().toISOString(), lastInteractionAt: null };
      mocks.unshift(created);
      return mockDelay(created);
    }
    return apiFetch<Contact>("/contacts", { method: "POST", body: input });
  },
};
