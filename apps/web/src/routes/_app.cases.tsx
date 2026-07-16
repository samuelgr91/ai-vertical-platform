import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Briefcase, ChevronRight, Loader2, Plus } from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { EmptyState } from "@/components/shared/EmptyState";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useAsync } from "@/hooks/useAsync";
import { caseService, type CaseRecord, type CaseStatus } from "@/services/caseService";

export const Route = createFileRoute("/_app/cases")({
  head: () => ({ meta: [{ title: "Casos — AI Vertical Platform" }] }),
  component: CasesPage,
});

const columns: { status: CaseStatus; label: string; tone: "info" | "warning" | "neutral" | "success"; next: CaseStatus | null }[] = [
  { status: "open", label: "Abertos", tone: "info", next: "in_progress" },
  { status: "in_progress", label: "Em andamento", tone: "warning", next: "waiting" },
  { status: "waiting", label: "Aguardando", tone: "neutral", next: "closed" },
  { status: "closed", label: "Concluídos", tone: "success", next: null },
];

const priorityTone = { high: "danger", medium: "warning", low: "neutral" } as const;

function formatRel(iso: string) {
  return new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

function CasesPage() {
  const { data, loading, error, refetch } = useAsync(() => caseService.list());
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ title: "", priority: "medium" as CaseRecord["priority"] });

  const handleCreate = async () => {
    if (!form.title) return;
    setSaving(true);
    try {
      await caseService.create({ title: form.title, priority: form.priority });
      setOpen(false);
      setForm({ title: "", priority: "medium" });
      refetch();
    } finally {
      setSaving(false);
    }
  };

  const handleAdvance = async (c: CaseRecord, next: CaseStatus) => {
    await caseService.updateStatus(c.id, next);
    refetch();
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Casos / Atendimentos"
        description="Visão kanban dos casos em curso. Cada coluna representa um status."
        actions={
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button size="sm">
                <Plus className="mr-2 h-4 w-4" />
                Novo caso
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Novo caso</DialogTitle>
                <DialogDescription>Crie um atendimento para acompanhar no kanban.</DialogDescription>
              </DialogHeader>
              <div className="grid gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="case-title">Título</Label>
                  <Input id="case-title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Ex: Consulta de retorno — Marcos" />
                </div>
                <div className="space-y-1.5">
                  <Label>Prioridade</Label>
                  <Select value={form.priority} onValueChange={(v) => setForm({ ...form, priority: v as CaseRecord["priority"] })}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="low">Baixa</SelectItem>
                      <SelectItem value="medium">Média</SelectItem>
                      <SelectItem value="high">Alta</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
                <Button onClick={handleCreate} disabled={!form.title || saving}>
                  {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Criar caso
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        }
      />

      {loading && <LoadingState variant="skeleton-cards" rows={4} />}
      {error && <ErrorState onRetry={refetch} />}
      {data && data.length === 0 && (
        <EmptyState
          icon={Briefcase}
          title="Nenhum caso ativo"
          description="Os casos aparecerão aqui assim que forem criados."
          actionLabel="Novo caso"
          onAction={() => setOpen(true)}
        />
      )}
      {data && data.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {columns.map((col) => {
            const items = data.filter((c) => c.status === col.status);
            return (
              <Card key={col.status} className="flex flex-col rounded-xl border-border/60 bg-card/40 shadow-sm">
                <div className="flex items-center justify-between border-b border-border/40 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <StatusBadge label={col.label} tone={col.tone} />
                    <span className="text-xs text-muted-foreground">{items.length}</span>
                  </div>
                </div>
                <CardContent className="flex flex-col gap-2 p-3">
                  {items.length === 0 && <p className="px-2 py-6 text-center text-xs text-muted-foreground">Sem casos</p>}
                  {items.map((c) => (
                    <CaseCard key={c.id} c={c} nextStatus={col.next} onAdvance={handleAdvance} />
                  ))}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

function CaseCard({ c, nextStatus, onAdvance }: { c: CaseRecord; nextStatus: CaseStatus | null; onAdvance: (c: CaseRecord, next: CaseStatus) => void }) {
  return (
    <div className="rounded-lg border border-border/60 bg-card p-3 transition hover:border-border hover:shadow-sm">
      <div className="flex items-start justify-between gap-2">
        <p className="text-sm font-medium leading-tight">{c.title}</p>
        <StatusBadge label={c.priority} tone={priorityTone[c.priority]} />
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{c.contactName}</p>
      <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
        <span>{c.assignee}</span>
        <span>{formatRel(c.updatedAt)}</span>
      </div>
      {nextStatus && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2 h-7 w-full justify-between px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => onAdvance(c, nextStatus)}
        >
          Avançar
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}
