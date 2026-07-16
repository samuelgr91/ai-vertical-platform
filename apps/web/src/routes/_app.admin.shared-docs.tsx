import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  Database,
  RefreshCw,
  CheckCircle2,
  Clock,
  AlertCircle,
  Loader2,
  Upload,
  BookOpen,
} from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAsync } from "@/hooks/useAsync";
import { apiFetch } from "@/services/api";

export const Route = createFileRoute("/_app/admin/shared-docs")({
  head: () => ({ meta: [{ title: "Base Médica Compartilhada — Admin" }] }),
  component: SharedDocsAdminPage,
});

interface SharedDoc {
  id: string;
  name: string;
  category: string;
  vertical: string;
  status: string;
  chunkCount: number;
  createdAt: string;
  updatedAt: string;
}

const STATUS_CONFIG: Record<string, { label: string; icon: typeof CheckCircle2; color: string }> = {
  PROCESSED: { label: "Indexado", icon: CheckCircle2, color: "text-emerald-600 dark:text-emerald-400" },
  PROCESSING: { label: "Processando", icon: Loader2, color: "text-blue-600 dark:text-blue-400" },
  PENDING: { label: "Pendente", icon: Clock, color: "text-amber-600 dark:text-amber-400" },
  FAILED: { label: "Falhou", icon: AlertCircle, color: "text-red-600 dark:text-red-400" },
};

const CATEGORY_LABELS: Record<string, string> = {
  CID10: "CID-10",
  PCDT: "PCDT",
  RECEITUARIO: "Receituário",
  RENAME: "RENAME",
  MEDICAMENTOS: "Medicamentos",
  SOAP_TEMPLATES: "SOAP",
};

function SharedDocCard({ doc, onReindex }: { doc: SharedDoc; onReindex: (id: string) => void }) {
  const [loading, setLoading] = useState(false);
  const cfg = STATUS_CONFIG[doc.status] ?? STATUS_CONFIG.PENDING;
  const Icon = cfg.icon;

  const handleReindex = async () => {
    setLoading(true);
    await onReindex(doc.id);
    setLoading(false);
  };

  return (
    <Card className="border-border/60 shadow-sm">
      <CardContent className="flex items-center justify-between gap-4 p-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted">
            <BookOpen className="h-4 w-4 text-muted-foreground" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{doc.name}</p>
            <div className="mt-0.5 flex items-center gap-2">
              <Badge variant="outline" className="rounded-full px-1.5 py-0 text-[10px]">
                {CATEGORY_LABELS[doc.category] ?? doc.category}
              </Badge>
              <span className="text-xs text-muted-foreground">{doc.chunkCount} chunks</span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-3">
          <div className={`flex items-center gap-1.5 text-xs ${cfg.color}`}>
            <Icon className={`h-3.5 w-3.5 ${doc.status === "PROCESSING" ? "animate-spin" : ""}`} />
            {cfg.label}
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 text-xs"
            onClick={handleReindex}
            disabled={loading || doc.status === "PROCESSING"}
          >
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            Re-indexar
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function SharedDocsAdminPage() {
  const docs = useAsync<SharedDoc[]>(() =>
    apiFetch<SharedDoc[]>("/shared-documents")
  );
  const [message, setMessage] = useState<string | null>(null);

  const handleReindex = async (id: string) => {
    try {
      const res = await apiFetch<{ message: string }>(`/shared-documents/index/${id}`, { method: "POST" });
      setMessage(res.message);
      setTimeout(() => setMessage(null), 4000);
      docs.refetch?.();
    } catch {
      // ignore
    }
  };

  // Group by category
  const grouped = (docs.data ?? []).reduce<Record<string, SharedDoc[]>>((acc, d) => {
    (acc[d.category] ??= []).push(d);
    return acc;
  }, {});

  const totalChunks = (docs.data ?? []).reduce((s, d) => s + d.chunkCount, 0);
  const indexed = (docs.data ?? []).filter((d) => d.status === "PROCESSED").length;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Base Médica Compartilhada"
        description="Documentos médicos públicos indexados na base RAG — disponíveis para todos os agentes e copiloto."
        actions={
          <Button size="sm" variant="outline" className="gap-1.5" disabled>
            <Upload className="h-4 w-4" />
            Upload documento
          </Button>
        }
      />

      {/* Stats */}
      <div className="grid grid-cols-3 gap-4">
        {[
          { label: "Total de documentos", value: docs.data?.length ?? 0, icon: Database },
          { label: "Indexados", value: indexed, icon: CheckCircle2 },
          { label: "Total de chunks", value: totalChunks.toLocaleString("pt-BR"), icon: BookOpen },
        ].map(({ label, value, icon: Icon }) => (
          <Card key={label} className="border-border/60">
            <CardContent className="flex items-center gap-3 p-4">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-muted">
                <Icon className="h-4 w-4 text-muted-foreground" />
              </div>
              <div>
                <p className="text-xl font-semibold">{value}</p>
                <p className="text-xs text-muted-foreground">{label}</p>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {message && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-700 dark:border-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-400">
          <CheckCircle2 className="h-4 w-4" />
          {message}
        </div>
      )}

      {docs.loading && <LoadingState variant="skeleton-cards" rows={6} />}

      {!docs.loading && Object.entries(grouped).map(([category, items]) => (
        <div key={category}>
          <h2 className="mb-3 text-sm font-semibold text-muted-foreground uppercase tracking-wide">
            {CATEGORY_LABELS[category] ?? category} ({items.length})
          </h2>
          <div className="space-y-2">
            {items.map((doc) => (
              <SharedDocCard key={doc.id} doc={doc} onReindex={handleReindex} />
            ))}
          </div>
        </div>
      ))}

      {!docs.loading && (docs.data?.length ?? 0) === 0 && (
        <div className="py-16 text-center text-sm text-muted-foreground">
          <Database className="mx-auto mb-3 h-8 w-8 opacity-30" />
          <p>Nenhum documento indexado.</p>
          <p className="mt-1 text-xs">
            Execute <code className="rounded bg-muted px-1">python scripts/index_shared_docs.py</code> para indexar.
          </p>
        </div>
      )}
    </div>
  );
}
