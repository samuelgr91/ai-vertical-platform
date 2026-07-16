import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface SearchResult {
  id: string;
  title: string;
  subtitle: string;
  href: string;
}

export interface SearchResults {
  contacts: SearchResult[];
  cases: SearchResult[];
  events: SearchResult[];
  documents: SearchResult[];
}

const EMPTY: SearchResults = { contacts: [], cases: [], events: [], documents: [] };

const mockData: SearchResults = {
  contacts: [
    { id: "c_001", title: "Marcos Pereira", subtitle: "marcos@example.com", href: "/contacts/c_001" },
    { id: "c_002", title: "Beatriz Lima", subtitle: "beatriz@example.com", href: "/contacts/c_002" },
  ],
  cases: [
    { id: "ca_001", title: "Retorno pós-procedimento — Marcos", subtitle: "Em andamento", href: "/cases" },
  ],
  events: [
    { id: "ev_001", title: "Consulta inicial — Marcos", subtitle: "06 jun, 09:00", href: "/events" },
  ],
  documents: [
    { id: "doc_001", title: "Protocolo pós-operatório", subtitle: "Protocolo", href: "/documents" },
  ],
};

export const searchService = {
  async search(q: string): Promise<SearchResults> {
    if (!q || q.trim().length < 2) return EMPTY;
    if (USE_MOCKS) {
      const lower = q.toLowerCase();
      const filter = (items: SearchResult[]) =>
        items.filter((r) => r.title.toLowerCase().includes(lower) || r.subtitle.toLowerCase().includes(lower));
      return mockDelay({
        contacts: filter(mockData.contacts),
        cases: filter(mockData.cases),
        events: filter(mockData.events),
        documents: filter(mockData.documents),
      });
    }
    return apiFetch<SearchResults>(`/search?q=${encodeURIComponent(q.trim())}`);
  },
};
