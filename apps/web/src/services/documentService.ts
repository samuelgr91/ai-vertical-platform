import { USE_MOCKS, apiFetch, apiUpload, mockDelay } from "./api";

export type DocumentStatus = "processing" | "indexed" | "failed";

export interface DocumentRecord {
  id: string;
  title: string;
  type: string;
  sizeKb: number;
  status: DocumentStatus;
  chunks: number;
  uploadedBy: string;
  uploadedAt: string;
}

const mocks: DocumentRecord[] = [
  { id: "d_001", title: "Protocolo pós-operatório.pdf", type: "Protocolo", sizeKb: 412, status: "indexed", chunks: 38, uploadedBy: "Ana Martins", uploadedAt: "2026-05-15T10:00:00Z" },
  { id: "d_002", title: "Anamnese padrão 2026.docx", type: "Formulário", sizeKb: 88, status: "indexed", chunks: 12, uploadedBy: "Ana Martins", uploadedAt: "2026-05-20T10:00:00Z" },
  { id: "d_003", title: "Termo de consentimento.pdf", type: "Termo", sizeKb: 220, status: "indexed", chunks: 9, uploadedBy: "Dra. Helena", uploadedAt: "2026-05-22T10:00:00Z" },
  { id: "d_004", title: "Tabela de serviços 2026.xlsx", type: "Tabela", sizeKb: 64, status: "processing", chunks: 0, uploadedBy: "Ana Martins", uploadedAt: "2026-06-02T09:00:00Z" },
  { id: "d_005", title: "Orientações nutricionais.pdf", type: "Orientação", sizeKb: 510, status: "failed", chunks: 0, uploadedBy: "Dr. Júlio", uploadedAt: "2026-06-01T15:00:00Z" },
];

export interface RagSource {
  document_id: string;
  title: string;
  chunk_index: number;
  snippet: string;
  score: number;
}

export interface RagResponse {
  answer: string;
  sources: RagSource[];
  model: string;
  tokens_used: number;
}

// Legacy alias kept for existing code
export type KnowledgeResult = RagSource;

export const documentService = {
  async list(): Promise<DocumentRecord[]> {
    if (USE_MOCKS) return mockDelay([...mocks]);
    return apiFetch<DocumentRecord[]>("/documents");
  },

  async upload(file: File, opts?: { contactId?: string; caseId?: string }): Promise<DocumentRecord> {
    if (USE_MOCKS) {
      const created: DocumentRecord = {
        id: `d_${Date.now()}`,
        title: file.name,
        type: file.name.split(".").pop()?.toUpperCase() ?? "Documento",
        sizeKb: Math.round(file.size / 1024),
        status: "processing",
        chunks: 0,
        uploadedBy: "Você",
        uploadedAt: new Date().toISOString(),
      };
      mocks.unshift(created);
      return mockDelay(created, 800);
    }
    const params = new URLSearchParams();
    if (opts?.contactId) params.set("contactId", opts.contactId);
    if (opts?.caseId) params.set("caseId", opts.caseId);
    const path = `/documents/upload${params.toString() ? `?${params}` : ""}`;
    return apiUpload<DocumentRecord>(path, file);
  },

  async search(query: string): Promise<RagResponse> {
    if (USE_MOCKS) {
      const sources: RagSource[] = mocks
        .filter((d) => d.status === "indexed")
        .map((d, i) => ({
          document_id: d.id,
          title: d.title,
          chunk_index: i,
          snippet: `…trecho relevante para "${query}" encontrado em ${d.title}. Conteúdo gerado a partir do chunk #${i + 1} com contexto suficiente para responder a pergunta…`,
          score: Math.max(0.5, 0.98 - i * 0.08),
        }));
      return mockDelay(
        {
          answer: `Resposta simulada para: "${query}"\n\nCom base nos documentos indexados, aqui está uma resposta de exemplo que demonstra o formato da resposta RAG com citação de fontes. [Fonte: ${sources[0]?.title ?? "documento"}]`,
          sources,
          model: "mock",
          tokens_used: 0,
        },
        500,
      );
    }
    return apiFetch<RagResponse>("/ai/rag/query", {
      method: "POST",
      body: JSON.stringify({ query }),
    });
  },
};
