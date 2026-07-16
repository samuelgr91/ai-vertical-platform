import { createFileRoute } from "@tanstack/react-router";
import { CheckCircle2, CheckSquare, XCircle } from "lucide-react";
import { useState } from "react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { EmptyState } from "@/components/shared/EmptyState";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAsync } from "@/hooks/useAsync";
import { approvalService, type Approval, type ApprovalStatus } from "@/services/approvalService";

export const Route = createFileRoute("/_app/approvals")({
  head: () => ({ meta: [{ title: "Aprovações — AI Vertical Platform" }] }),
  component: ApprovalsPage,
});

function timeAgo(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "agora";
  if (m < 60) return `há ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `há ${h}h`;
  return `há ${Math.floor(h / 24)}d`;
}

function ApprovalsPage() {
  const { data, loading, error, refetch } = useAsync(() => approvalService.list());
  const [busy, setBusy] = useState<Record<string, boolean>>({});

  async function decide(a: Approval, decision: "approved" | "rejected") {
    setBusy((b) => ({ ...b, [a.id]: true }));
    await approvalService.decide(a.id, decision);
    setBusy((b) => ({ ...b, [a.id]: false }));
    refetch();
  }

  const pending = data?.filter((a) => a.status === "pending") ?? [];
  const history = data?.filter((a) => a.status !== "pending") ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Aprovações humanas"
        description="Respostas marcadas pelo agente Compliance ou por regras do vertical aguardam revisão antes de serem enviadas."
      />

      {loading && <LoadingState variant="skeleton-rows" rows={4} />}
      {error && <ErrorState onRetry={refetch} />}

      {data && (
        <Tabs defaultValue="pending">
          <TabsList>
            <TabsTrigger value="pending">
              Pendentes
              <span className="ml-2 rounded-full bg-muted px-1.5 text-xs">{pending.length}</span>
            </TabsTrigger>
            <TabsTrigger value="history">Histórico</TabsTrigger>
          </TabsList>

          <TabsContent value="pending" className="mt-4 space-y-3">
            {pending.length === 0 && (
              <EmptyState icon={CheckCircle2} title="Sem aprovações pendentes" description="Tudo em dia." />
            )}
            {pending.map((a) => (
              <ApprovalCard key={a.id} a={a} onDecide={decide} busy={busy[a.id]} showActions />
            ))}
          </TabsContent>

          <TabsContent value="history" className="mt-4 space-y-3">
            {history.length === 0 && <EmptyState icon={CheckSquare} title="Sem histórico" />}
            {history.map((a) => (
              <ApprovalCard key={a.id} a={a} />
            ))}
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

const statusTone: Record<ApprovalStatus, "warning" | "success" | "danger"> = {
  pending: "warning",
  approved: "success",
  rejected: "danger",
};
const statusLabel: Record<ApprovalStatus, string> = {
  pending: "Pendente",
  approved: "Aprovada",
  rejected: "Rejeitada",
};

interface CardProps {
  a: Approval;
  onDecide?: (a: Approval, d: "approved" | "rejected") => void;
  busy?: boolean;
  showActions?: boolean;
}

function ApprovalCard({ a, onDecide, busy, showActions }: CardProps) {
  return (
    <Card className="rounded-xl border-border/60 shadow-sm">
      <CardContent className="p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-semibold">{a.conversationTitle}</p>
              <StatusBadge label={statusLabel[a.status]} tone={statusTone[a.status]} />
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              <span>Agente: <strong className="text-foreground">{a.agentName}</strong></span>
              <span>·</span>
              <span>Contato: <strong className="text-foreground">{a.contactName}</strong></span>
              <span>·</span>
              <span>{new Date(a.requestedAt).toLocaleString("pt-BR")} · {timeAgo(a.requestedAt)}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              <strong className="text-foreground">Motivo:</strong> {a.reason}
            </p>
            <div className="mt-2 rounded-lg border border-border/60 bg-muted/40 p-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Resposta sugerida</p>
              <p className="mt-1 text-sm">{a.preview}</p>
            </div>
          </div>

          {showActions && (
            <div className="flex shrink-0 gap-2 lg:flex-col">
              <Button size="sm" disabled={busy} onClick={() => onDecide?.(a, "approved")}>
                <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                Aprovar
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onDecide?.(a, "rejected")}>
                <XCircle className="mr-1.5 h-3.5 w-3.5" />
                Rejeitar
              </Button>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
