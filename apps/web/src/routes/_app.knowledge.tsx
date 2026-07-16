import { createFileRoute } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import { FileSearch, Loader2, Search, Sparkles } from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { EmptyState } from "@/components/shared/EmptyState";
import { ErrorState } from "@/components/shared/ErrorState";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { documentService, type RagResponse } from "@/services/documentService";

export const Route = createFileRoute("/_app/knowledge")({
  head: () => ({ meta: [{ title: "Base de conhecimento — AI Vertical Platform" }] }),
  component: KnowledgePage,
});

function KnowledgePage() {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<RagResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await documentService.search(query.trim());
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err : new Error("Erro"));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Base de conhecimento"
        description="Busca semântica sobre os documentos indexados do tenant. Powered by RAG + pgvector."
      />

      <Card className="rounded-xl border-border/60 shadow-sm">
        <CardContent className="p5">
          <form onSubmit={onSubmit} className="flex gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder='Ex.: "Quais as orientações pós-procedimento?"'
                className="pl-9"
              />
            </div>
            <Button type="submit" disabled={loading || !query.trim()}>
              {loading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}
              Buscar
            </Button>
          </form>
        </CardContent>
      </Card>

      {error && <ErrorState onRetry={() => onSubmit({ preventDefault: () => {} } as FormEvent)} />}

      {!result && !loading && !error && (
        <EmptyState
          icon={FileSearch}
          title="Faça uma pergunta"
          description="O assistente irá responder com base nos documentos indexados e indicar as fontes utilizadas."
        />
      )}

      {result && (
        <div className="space-y-4">
          {/* LLM answer */}
          <Card className="rounded-xl border-border/60 shadow-sm">
            <CardContent className="p-5 space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Sparkles className="h-4 w-4 text-primary" />
                Resposta gerada
                {result.tokens_used > 0 && (
                  <span className="ml-auto text-xs text-muted-foreground font-normal">
                    {result.tokens_used} tokens · {result.model}
                  </span>
                )}
              </div>
              <p className="text-sm whitespace-pre-wrap leading-relaxed">{result.answer}</p>
            </CardContent>
          </Card>

          {/* Sources */}
          {result.sources.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                Fontes ({result.sources.length})
              </p>
              {result.sources.map((s, i) => (
                <Card key={`${s.document_id}-${s.chunk_index}`} className="rounded-xl border-border/60 shadow-sm transition hover:border-border">
                  <CardContent className="p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold truncate">{s.title}</p>
                        <p className="mt-1 text-xs text-muted-foreground line-clamp-3">{s.snippet}</p>
                      </div>
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <Badge variant="outline" className="rounded-full text-xs">
                          {(s.score * 100).toFixed(0)}% match
                        </Badge>
                        <span className="text-xs text-muted-foreground">trecho {s.chunk_index + 1}</span>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
