import { useState, useCallback } from "react";

export interface SoapNote {
  subjetivo: string;
  objetivo: string;
  avaliacao: string;
  plano: string;
}

export interface Cid10Item {
  codigo: string;
  descricao: string;
  principal: boolean;
}

export interface PrescricaoItem {
  medicamento: string;
  dose: string;
  posologia: string;
  duracao: string;
  observacoes: string;
}

export interface FonteRAG {
  name: string;
  url?: string;
  page?: number | null;
}

export interface CopilotoResult {
  tipo: string;
  resposta_clinica?: string;
  soap: SoapNote;
  cid10: Cid10Item[];
  prescricao: {
    tipo_receituario: string;
    itens: PrescricaoItem[];
    requer_validacao_medica: boolean;
  } | null;
  orientacoes_paciente: {
    titulo: string;
    instrucoes: string[];
    alertas: string[];
    retorno: string;
  };
  aviso: string;
  fontes_rag: FonteRAG[] | string[];
}

// Partial result built progressively during streaming
export type PartialCopilotoResult = Partial<CopilotoResult> & { raw_tokens?: string };

export interface UseCopilotoReturn {
  result: CopilotoResult | null;
  partial: PartialCopilotoResult;
  isLoading: boolean;
  currentStep: string | null;
  error: string | null;
  run: (consultationText: string, tenantId?: string) => Promise<void>;
  reset: () => void;
}

const AI_SERVICE_URL = import.meta.env.VITE_AI_SERVICE_URL ?? "http://localhost:8000";

export function useCopiloto(): UseCopilotoReturn {
  const [result, setResult] = useState<CopilotoResult | null>(null);
  const [partial, setPartial] = useState<PartialCopilotoResult>({});
  const [isLoading, setIsLoading] = useState(false);
  const [currentStep, setCurrentStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reset = useCallback(() => {
    setResult(null);
    setPartial({});
    setIsLoading(false);
    setCurrentStep(null);
    setError(null);
  }, []);

  const run = useCallback(async (consultationText: string, tenantId?: string) => {
    if (!consultationText.trim()) return;

    setIsLoading(true);
    setError(null);
    setResult(null);
    setPartial({});
    setCurrentStep("Iniciando análise...");

    // Get tenantId from localStorage if not provided
    const storedUser = localStorage.getItem("avp.user");
    const resolvedTenantId = tenantId ?? (storedUser ? (JSON.parse(storedUser).tenant?.id ?? "") : "");

    try {
      const response = await fetch(`${AI_SERVICE_URL}/copiloto/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tenant_id: resolvedTenantId,
          consultation_text: consultationText,
        }),
      });

      if (!response.ok || !response.body) {
        throw new Error(`Erro ao iniciar Copiloto: ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let tokens = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const raw = line.slice(6).trim();
          if (raw === "[DONE]") continue;
          try {
            const evt = JSON.parse(raw) as {
              type: string;
              content?: string;
              label?: string;
              sources?: string[];
              result?: CopilotoResult;
              message?: string;
            };
            if (evt.type === "token" && evt.content) {
              tokens += evt.content;
              // Don't show raw JSON tokens — just keep currentStep visible
            } else if (evt.type === "step") {
              setCurrentStep(evt.label ?? "Processando...");
            } else if (evt.type === "done" && evt.result) {
              setResult(evt.result as CopilotoResult);
              setPartial({});
            } else if (evt.type === "error") {
              setError(evt.message ?? "Erro desconhecido");
            }
          } catch {
            // skip malformed lines
          }
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro ao processar consulta");
    } finally {
      setIsLoading(false);
      setCurrentStep(null);
    }
  }, []);

  return { result, partial, isLoading, currentStep, error, run, reset };
}
