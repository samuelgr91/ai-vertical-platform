import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  BarChart2,
  Bot,
  Briefcase,
  Download,
  FileText,
  MessageSquare,
  Users,
  Zap,
} from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useAsync } from "@/hooks/useAsync";
import { reportService } from "@/services/reportService";
import { contactService } from "@/services/contactService";
import { caseService } from "@/services/caseService";

export const Route = createFileRoute("/_app/reports")({
  head: () => ({ meta: [{ title: "Relatórios — AI Vertical Platform" }] }),
  component: ReportsPage,
});

type RangeKey = "7d" | "30d" | "90d" | "month";

const RANGES: { key: RangeKey; label: string }[] = [
  { key: "7d", label: "7 dias" },
  { key: "30d", label: "30 dias" },
  { key: "90d", label: "90 dias" },
  { key: "month", label: "Este mês" },
];

function buildRange(key: RangeKey): { from: string; to: string } {
  const to = new Date();
  const from = new Date();
  if (key === "7d") from.setDate(to.getDate() - 7);
  else if (key === "30d") from.setDate(to.getDate() - 30);
  else if (key === "90d") from.setDate(to.getDate() - 90);
  else {
    from.setDate(1);
    from.setHours(0, 0, 0, 0);
  }
  return { from: from.toISOString(), to: to.toISOString() };
}

function SummaryCard({
  label,
  value,
  icon: Icon,
  sub,
}: {
  label: string;
  value: number | string;
  icon: typeof Users;
  sub?: string;
}) {
  return (
    <Card className="rounded-xl border-border/60 shadow-sm">
      <CardContent className="p-5">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {label}
            </p>
            <p className="mt-1 text-2xl font-semibold tracking-tight">{value}</p>
            {sub && <p className="text-xs text-muted-foreground">{sub}</p>}
          </div>
          <div className="rounded-lg bg-muted p-2.5">
            <Icon className="h-4 w-4 text-muted-foreground" />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function ReportsPage() {
  const [rangeKey, setRangeKey] = useState<RangeKey>("30d");
  const range = buildRange(rangeKey);
  const [exporting, setExporting] = useState<"contacts" | "cases" | "usage" | null>(null);

  const summary = useAsync(() => reportService.getSummary(range.from, range.to), [rangeKey]);
  const usage = useAsync(() => reportService.getAiUsage(range.from, range.to), [rangeKey]);

  const handleExportContacts = async () => {
    setExporting("contacts");
    try {
      const contacts = await contactService.list();
      reportService.exportCsv(
        contacts.map((c) => ({
          id: c.id,
          nome: c.name,
          email: c.email ?? "",
          telefone: c.phone ?? "",
          tags: (c.tags ?? []).join(";"),
          criadoEm: c.createdAt ?? "",
        })),
        "contatos.csv",
      );
    } finally {
      setExporting(null);
    }
  };

  const handleExportCases = async () => {
    setExporting("cases");
    try {
      const cases = await caseService.list();
      reportService.exportCsv(
        cases.map((c) => ({
          id: c.id,
          titulo: c.title,
          status: c.status,
          prioridade: c.priority ?? "",
          contato: c.contactName ?? "",
          responsavel: c.assignee ?? "",
          atualizadoEm: c.updatedAt ?? "",
        })),
        "casos.csv",
      );
    } finally {
      setExporting(null);
    }
  };

  const handleExportUsage = () => {
    if (!usage.data) return;
    reportService.exportCsv(
      usage.data.map((r) => ({
        agente: r.agentName,
        tipo: r.agentType,
        totalRuns: r.totalRuns,
        concluidos: r.completed,
        falhos: r.failed,
        aguardando: r.awaiting,
        taxaSucesso: r.successRate === null ? "" : `${r.successRate}%`,
        totalTokens: r.totalTokens,
        custoUSD: r.estimatedCostUsd,
        latenciaMs: r.avgLatencyMs ?? "",
      })),
      "uso-ia.csv",
    );
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Relatórios"
        description="Resumo de atividade e uso de IA com exportação em CSV."
      />

      {/* Range selector */}
      <div className="flex gap-2">
        {RANGES.map((r) => (
          <Button
            key={r.key}
            variant={rangeKey === r.key ? "default" : "outline"}
            size="sm"
            className="h-8"
            onClick={() => setRangeKey(r.key)}
          >
            {r.label}
          </Button>
        ))}
      </div>

      {/* Summary cards */}
      {summary.loading && <LoadingState variant="skeleton-cards" rows={4} />}
      {summary.error && <ErrorState onRetry={summary.refetch} />}
      {summary.data && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <SummaryCard
            label="Novos contatos"
            value={summary.data.contacts.toLocaleString("pt-BR")}
            icon={Users}
          />
          <SummaryCard
            label="Novos casos"
            value={summary.data.cases.toLocaleString("pt-BR")}
            icon={Briefcase}
          />
          <SummaryCard
            label="Conversas"
            value={summary.data.conversations.toLocaleString("pt-BR")}
            icon={MessageSquare}
          />
          <SummaryCard
            label="Documentos"
            value={summary.data.documents.toLocaleString("pt-BR")}
            icon={FileText}
          />
        </div>
      )}

      {/* AI usage block */}
      <div className="grid gap-4 lg:grid-cols-3">
        {summary.data && (
          <Card className="rounded-xl border-border/60 shadow-sm lg:col-span-1">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-semibold flex items-center gap-2">
                <Zap className="h-4 w-4" /> Uso de IA
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 p-5 pt-0">
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Execuções totais</span>
                <span className="font-semibold">
                  {summary.data.agentRuns.toLocaleString("pt-BR")}
                </span>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Taxa de sucesso</span>
                <Badge
                  variant="outline"
                  className="rounded-full bg-emerald-500/10 text-emerald-700 border-emerald-500/20 dark:text-emerald-300"
                >
                  {summary.data.successRate === null ? "—" : `${summary.data.successRate}%`}
                </Badge>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Tokens consumidos</span>
                <span className="font-semibold">
                  {summary.data.totalTokens.toLocaleString("pt-BR")}
                </span>
              </div>
              <div className="flex items-center justify-between text-sm border-t border-border/40 pt-3">
                <span className="font-medium">Custo estimado</span>
                <span className="text-lg font-semibold">
                  US$ {summary.data.estimatedCostUsd.toFixed(2)}
                </span>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Per-agent usage table */}
        <Card className="rounded-xl border-border/60 shadow-sm lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <Bot className="h-4 w-4" /> Por agente
            </CardTitle>
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 text-xs"
              onClick={handleExportUsage}
              disabled={!usage.data || exporting === "usage"}
            >
              <Download className="h-3.5 w-3.5" />
              CSV
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            {usage.loading && (
              <div className="p-5">
                <LoadingState variant="skeleton-rows" rows={4} />
              </div>
            )}
            {usage.error && (
              <div className="p-5">
                <ErrorState onRetry={usage.refetch} />
              </div>
            )}
            {usage.data && (
              <div className="overflow-hidden rounded-b-xl">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border/60 bg-muted/40">
                      <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Agente
                      </th>
                      <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Runs
                      </th>
                      <th className="hidden px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground sm:table-cell">
                        Sucesso
                      </th>
                      <th className="hidden px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground md:table-cell">
                        Tokens
                      </th>
                      <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Custo
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.data.map((row, i) => (
                      <tr
                        key={row.agentId}
                        className={`border-b border-border/40 transition-colors hover:bg-muted/30 ${i % 2 === 0 ? "" : "bg-muted/10"}`}
                      >
                        <td className="px-4 py-3">
                          <div>
                            <p className="font-medium">{row.agentName}</p>
                            <p className="text-xs text-muted-foreground">{row.agentType}</p>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-medium">{row.totalRuns}</td>
                        <td className="hidden px-4 py-3 text-right sm:table-cell">
                          <span
                            className={`text-xs font-medium ${row.successRate === null ? "text-muted-foreground" : row.successRate >= 95 ? "text-emerald-600 dark:text-emerald-400" : row.successRate >= 80 ? "text-amber-600 dark:text-amber-400" : "text-rose-600 dark:text-rose-400"}`}
                          >
                            {row.successRate === null ? "—" : `${row.successRate}%`}
                          </span>
                        </td>
                        <td className="hidden px-4 py-3 text-right text-muted-foreground md:table-cell">
                          {row.totalTokens.toLocaleString("pt-BR")}
                        </td>
                        <td className="px-4 py-3 text-right font-medium">
                          {row.estimatedCostUsd > 0
                            ? `US$ ${row.estimatedCostUsd.toFixed(2)}`
                            : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Export section */}
      <Card className="rounded-xl border-border/60 shadow-sm">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <BarChart2 className="h-4 w-4" /> Exportar dados
          </CardTitle>
        </CardHeader>
        <CardContent className="p-5 pt-0">
          <p className="text-xs text-muted-foreground mb-4">
            Exporte os dados da plataforma em formato CSV para uso em planilhas ou ferramentas
            externas.
          </p>
          <div className="flex flex-wrap gap-3">
            <Button
              variant="outline"
              className="gap-2"
              onClick={handleExportContacts}
              disabled={exporting === "contacts"}
            >
              <Download className="h-4 w-4" />
              {exporting === "contacts" ? "Exportando…" : "Contatos (CSV)"}
            </Button>
            <Button
              variant="outline"
              className="gap-2"
              onClick={handleExportCases}
              disabled={exporting === "cases"}
            >
              <Download className="h-4 w-4" />
              {exporting === "cases" ? "Exportando…" : "Casos (CSV)"}
            </Button>
            <Button
              variant="outline"
              className="gap-2"
              onClick={handleExportUsage}
              disabled={!usage.data}
            >
              <Download className="h-4 w-4" />
              Uso de IA (CSV)
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
