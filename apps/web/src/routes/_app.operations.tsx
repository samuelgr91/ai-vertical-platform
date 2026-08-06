import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CalendarSync,
  CheckCircle2,
  Clock3,
  Database,
  ListRestart,
  RefreshCw,
  ServerCog,
  ShieldAlert,
  Timer,
  UsersRound,
  Workflow,
  XCircle,
} from "lucide-react";
import { ErrorState } from "@/components/shared/ErrorState";
import { LoadingState } from "@/components/shared/LoadingState";
import { MetricCard } from "@/components/shared/MetricCard";
import { PageHeader } from "@/components/shared/PageHeader";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useAsync } from "@/hooks/useAsync";
import {
  operationsService,
  type OperationsEvent,
  type OperationsOverview,
} from "@/services/operationsService";

export const Route = createFileRoute("/_app/operations")({
  head: () => ({ meta: [{ title: "Operações — AI Vertical Platform" }] }),
  component: OperationsPage,
});

const DAY_MS = 86_400_000;

function toInputValue(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function toIso(value: string): string {
  return new Date(value).toISOString();
}

function formatNumber(value: number | null, suffix = ""): string {
  return value === null ? "—" : `${value.toLocaleString("pt-BR")}${suffix}`;
}

function statusTone(status: string): "success" | "warning" | "danger" | "info" | "neutral" {
  if (
    [
      "ready",
      "available",
      "success",
      "replay",
      "COMPLETED",
      "SENT",
      "SYNCED",
      "CONFIRMED",
    ].includes(status)
  ) {
    return "success";
  }
  if (["retry", "RETRY", "RETRY_SCHEDULED", "PENDING", "PROCESSING", "QUEUED"].includes(status)) {
    return "warning";
  }
  if (["failure", "lost", "unavailable", "FAILED", "AMBIGUOUS", "CONFLICT"].includes(status)) {
    return "danger";
  }
  if (["started", "active"].includes(status)) return "info";
  return "neutral";
}

function StatusRows({ values }: { values: Record<string, number> }) {
  const total = Object.values(values).reduce((sum, value) => sum + value, 0);
  const rows = Object.entries(values).sort((a, b) => b[1] - a[1]);
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">Nenhum registro no período.</p>;
  }
  return (
    <div className="space-y-3">
      {rows.map(([status, count]) => {
        const percentage = total === 0 ? 0 : (count / total) * 100;
        return (
          <div key={status} className="space-y-1.5">
            <div className="flex items-center justify-between gap-3 text-xs">
              <StatusBadge label={status} tone={statusTone(status)} />
              <span className="font-medium tabular-nums">
                {count.toLocaleString("pt-BR")} · {Math.round(percentage)}%
              </span>
            </div>
            <Progress value={percentage} className="h-1.5" />
          </div>
        );
      })}
    </div>
  );
}

function ReadinessPanel({ overview }: { overview: OperationsOverview }) {
  return (
    <Card className="rounded-xl border-border/60">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-3">
          <CardTitle className="flex items-center gap-2 text-sm">
            <ServerCog className="h-4 w-4" />
            Dependências essenciais
          </CardTitle>
          <StatusBadge
            label={overview.readiness.status === "ready" ? "Pronto" : "Não pronto"}
            tone={overview.readiness.status === "ready" ? "success" : "danger"}
          />
        </div>
      </CardHeader>
      <CardContent className="grid gap-2 sm:grid-cols-2">
        {Object.entries(overview.readiness.checks).map(([name, check]) => (
          <div
            key={name}
            className="flex items-center justify-between rounded-lg border border-border/50 bg-muted/20 px-3 py-2"
          >
            <div className="flex items-center gap-2">
              {check.status === "ready" ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              ) : (
                <XCircle className="h-4 w-4 text-rose-600" />
              )}
              <span className="text-sm capitalize">{name}</span>
            </div>
            <span className="text-xs tabular-nums text-muted-foreground">{check.latencyMs} ms</span>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function IncidentPanel({ overview }: { overview: OperationsOverview }) {
  const incidents = [
    { label: "Handoffs ativos", value: overview.incidents.activeHandoffs, icon: UsersRound },
    { label: "Mensagens falhas", value: overview.incidents.failedMessages, icon: ShieldAlert },
    { label: "Falhas de enqueue", value: overview.incidents.enqueueFailures, icon: ListRestart },
    {
      label: "Entregas ambíguas",
      value: overview.incidents.ambiguousDeliveries,
      icon: AlertTriangle,
    },
    {
      label: "Outbox Calendar falha",
      value: overview.incidents.failedCalendarCommands,
      icon: CalendarSync,
    },
    {
      label: "Conflitos Calendar",
      value: overview.incidents.calendarConflicts,
      icon: CalendarSync,
    },
    {
      label: "Agendas Google desatualizadas",
      value: overview.incidents.staleGoogleConnections,
      icon: Clock3,
    },
    {
      label: "Compensações Google pendentes",
      value: overview.incidents.pendingCalendarCompensations,
      icon: ListRestart,
    },
    {
      label: "Reagendamentos expirados",
      value: overview.incidents.expiredPendingReschedules,
      icon: Clock3,
    },
  ];
  const total = incidents.reduce((sum, incident) => sum + incident.value, 0);
  return (
    <Card className="rounded-xl border-border/60">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="flex items-center gap-2 text-sm">
            <AlertTriangle className="h-4 w-4" />
            Incidentes que exigem atenção
          </CardTitle>
          <StatusBadge
            label={total === 0 ? "Sem pendências" : `${total} pendência${total === 1 ? "" : "s"}`}
            tone={total === 0 ? "success" : "danger"}
          />
        </div>
      </CardHeader>
      <CardContent className="grid gap-2 sm:grid-cols-2">
        {incidents.map(({ label, value, icon: Icon }) => (
          <div
            key={label}
            className="flex items-center justify-between rounded-lg border border-border/50 px-3 py-2"
          >
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <Icon className="h-3.5 w-3.5" />
              {label}
            </span>
            <span className={value > 0 ? "font-semibold text-rose-600" : "font-medium"}>
              {value}
            </span>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function EventTimeline({ events, loading }: { events: OperationsEvent[]; loading: boolean }) {
  if (loading) return <LoadingState variant="skeleton-rows" rows={5} />;
  if (events.length === 0) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">Nenhum evento encontrado.</p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Horário</TableHead>
            <TableHead>Etapa / evento</TableHead>
            <TableHead>Resultado</TableHead>
            <TableHead>Duração</TableHead>
            <TableHead>Correlação</TableHead>
            <TableHead>Erro</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {events.map((event) => (
            <TableRow key={event.id}>
              <TableCell className="whitespace-nowrap text-xs">
                {new Date(event.createdAt).toLocaleString("pt-BR")}
              </TableCell>
              <TableCell>
                <p className="text-xs font-medium">{event.eventCode}</p>
                <p className="text-[11px] text-muted-foreground">{event.stage}</p>
              </TableCell>
              <TableCell>
                <StatusBadge label={event.outcome} tone={statusTone(event.outcome)} />
              </TableCell>
              <TableCell className="text-xs tabular-nums">
                {event.durationMs === null ? "—" : `${event.durationMs} ms`}
              </TableCell>
              <TableCell>
                <code className="text-[10px]" title={event.correlationId}>
                  {event.correlationId.slice(0, 12)}
                </code>
              </TableCell>
              <TableCell className="text-xs text-rose-600">{event.errorCode ?? "—"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function OperationsPage() {
  const initialTo = useMemo(() => new Date(), []);
  const initialFrom = useMemo(() => new Date(initialTo.getTime() - DAY_MS), [initialTo]);
  const [fromInput, setFromInput] = useState(toInputValue(initialFrom));
  const [toInput, setToInput] = useState(toInputValue(initialTo));
  const [range, setRange] = useState({
    from: initialFrom.toISOString(),
    to: initialTo.toISOString(),
  });
  const [stage, setStage] = useState("all");
  const [outcome, setOutcome] = useState("all");
  const [correlationId, setCorrelationId] = useState("");
  const [appliedTimeline, setAppliedTimeline] = useState({
    stage: "all",
    outcome: "all",
    correlationId: "",
  });
  const [page, setPage] = useState(1);

  const overview = useAsync(() => operationsService.getOverview(range), [range.from, range.to]);
  const timeline = useAsync(
    () =>
      operationsService.getEvents({
        ...range,
        stage: appliedTimeline.stage === "all" ? undefined : appliedTimeline.stage,
        outcome: appliedTimeline.outcome === "all" ? undefined : appliedTimeline.outcome,
        correlationId: appliedTimeline.correlationId || undefined,
        page,
        pageSize: 25,
      }),
    [
      range.from,
      range.to,
      appliedTimeline.stage,
      appliedTimeline.outcome,
      appliedTimeline.correlationId,
      page,
    ],
  );

  const applyRange = () => {
    setRange({ from: toIso(fromInput), to: toIso(toInput) });
    setPage(1);
  };
  const applyTimeline = () => {
    setAppliedTimeline({ stage, outcome, correlationId: correlationId.trim() });
    setPage(1);
  };
  const refresh = () => {
    overview.refetch();
    timeline.refetch();
  };
  const invalidRange =
    !fromInput ||
    !toInput ||
    Number.isNaN(new Date(fromInput).getTime()) ||
    Number.isNaN(new Date(toInput).getTime()) ||
    new Date(fromInput) >= new Date(toInput);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Operações"
        description="Saúde da stack, fila, processamento, entregas, Calendar e eventos sanitizados."
        actions={
          <Button variant="outline" size="sm" onClick={refresh} className="gap-2">
            <RefreshCw className="h-4 w-4" />
            Atualizar
          </Button>
        }
      />

      <Card className="rounded-xl border-border/60">
        <CardContent className="grid gap-3 p-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <div className="space-y-1.5">
            <Label htmlFor="ops-from">De</Label>
            <Input
              id="ops-from"
              type="datetime-local"
              value={fromInput}
              onChange={(event) => setFromInput(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ops-to">Até</Label>
            <Input
              id="ops-to"
              type="datetime-local"
              value={toInput}
              onChange={(event) => setToInput(event.target.value)}
            />
          </div>
          <Button onClick={applyRange} disabled={invalidRange}>
            Aplicar período
          </Button>
        </CardContent>
      </Card>

      {overview.loading && <LoadingState variant="skeleton-cards" rows={6} />}
      {overview.error && <ErrorState onRetry={overview.refetch} />}
      {overview.data && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Eventos operacionais"
              value={overview.data.observability.total}
              icon={Activity}
              hint="Eventos sanitizados no período"
            />
            <MetricCard
              label="Sucesso operacional"
              value={formatNumber(overview.data.observability.successRate, "%")}
              icon={CheckCircle2}
              hint="Sucesso + replay idempotente"
            />
            <MetricCard
              label="Latência p50"
              value={formatNumber(overview.data.observability.durationMs.p50, " ms")}
              icon={Timer}
              hint={`p95: ${formatNumber(overview.data.observability.durationMs.p95, " ms")}`}
            />
            <MetricCard
              label="Fila aguardando"
              value={overview.data.queue.counts.waiting ?? 0}
              icon={Workflow}
              hint={`${overview.data.queue.counts.active ?? 0} job(s) ativo(s)`}
            />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <ReadinessPanel overview={overview.data} />
            <IncidentPanel overview={overview.data} />
          </div>

          <Card className="rounded-xl border-border/60">
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <CalendarSync className="h-4 w-4" />
                    Google Calendar — fonte operacional de verdade
                  </CardTitle>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Meta de propagação:{" "}
                    {overview.data.calendar.googleAuthority.targetLatencyMs / 1000}s; consulta de
                    segurança: {overview.data.calendar.googleAuthority.fallbackPollMs / 1000}s.
                  </p>
                </div>
                <StatusBadge
                  label={
                    overview.data.calendar.googleAuthority.connections.stale === 0
                      ? "Sincronização saudável"
                      : `${overview.data.calendar.googleAuthority.connections.stale} agenda(s) atrasada(s)`
                  }
                  tone={
                    overview.data.calendar.googleAuthority.connections.stale === 0
                      ? "success"
                      : "danger"
                  }
                />
              </div>
            </CardHeader>
            <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <MetricCard
                label="Agendas conectadas"
                value={overview.data.calendar.googleAuthority.connections.total}
                icon={CalendarSync}
                hint={`${overview.data.calendar.googleAuthority.connections.activeWatchChannels} push channel(is) ativo(s)`}
              />
              <MetricCard
                label="Maior atraso observado"
                value={formatNumber(
                  overview.data.calendar.googleAuthority.connections.maxObservedLagMs,
                  " ms",
                )}
                icon={Timer}
                hint="Desde o último sync confirmado"
              />
              <MetricCard
                label="Bloqueios pessoais"
                value={overview.data.calendar.googleAuthority.externalBusyBlocks}
                icon={Clock3}
                hint="Somente blocos futuros e ocupados"
              />
              <MetricCard
                label="Mutações Google"
                value={overview.data.calendar.googleAuthority.mutations.total}
                icon={Workflow}
                hint="No período selecionado"
              />
              <MetricCard
                label="Alterações manuais"
                value={overview.data.calendar.googleAuthority.patientNotices.total}
                icon={AlertTriangle}
                hint="Avisos preservados para o paciente"
              />
            </CardContent>
          </Card>

          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            <Card className="rounded-xl border-border/60">
              <CardHeader>
                <CardTitle className="text-sm">Mensagens</CardTitle>
              </CardHeader>
              <CardContent>
                <StatusRows values={overview.data.processing.byStatus} />
              </CardContent>
            </Card>
            <Card className="rounded-xl border-border/60">
              <CardHeader>
                <CardTitle className="text-sm">Entregas</CardTitle>
              </CardHeader>
              <CardContent>
                <StatusRows values={overview.data.deliveries.byStatus} />
              </CardContent>
            </Card>
            <Card className="rounded-xl border-border/60">
              <CardHeader>
                <CardTitle className="text-sm">Outbox Calendar</CardTitle>
              </CardHeader>
              <CardContent>
                <StatusRows values={overview.data.calendar.outbox.byStatus} />
              </CardContent>
            </Card>
            <Card className="rounded-xl border-border/60">
              <CardHeader>
                <CardTitle className="text-sm">Reagendamentos</CardTitle>
              </CardHeader>
              <CardContent>
                <StatusRows values={overview.data.reschedules.byStatus} />
              </CardContent>
            </Card>
            <Card className="rounded-xl border-border/60">
              <CardHeader>
                <CardTitle className="text-sm">Mutações Google</CardTitle>
              </CardHeader>
              <CardContent>
                <StatusRows values={overview.data.calendar.googleAuthority.mutations.byStatus} />
              </CardContent>
            </Card>
            <Card className="rounded-xl border-border/60">
              <CardHeader>
                <CardTitle className="text-sm">Alterações manuais</CardTitle>
              </CardHeader>
              <CardContent>
                <StatusRows values={overview.data.calendar.googleAuthority.patientNotices.byType} />
              </CardContent>
            </Card>
          </div>
        </>
      )}

      <Card className="rounded-xl border-border/60">
        <CardHeader className="space-y-4">
          <div>
            <CardTitle className="flex items-center gap-2 text-sm">
              <Database className="h-4 w-4" />
              Timeline operacional
            </CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">
              Somente códigos, IDs técnicos e tempos; mensagens, prompts e dados clínicos não são
              copiados.
            </p>
          </div>
          <div className="grid gap-2 md:grid-cols-[160px_160px_1fr_auto]">
            <Select value={stage} onValueChange={setStage}>
              <SelectTrigger>
                <SelectValue placeholder="Etapa" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas as etapas</SelectItem>
                {[
                  "webhook",
                  "queue",
                  "worker",
                  "lock",
                  "agent",
                  "state",
                  "delivery",
                  "calendar",
                  "reschedule",
                  "security",
                ].map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={outcome} onValueChange={setOutcome}>
              <SelectTrigger>
                <SelectValue placeholder="Resultado" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos os resultados</SelectItem>
                {[
                  "started",
                  "success",
                  "retry",
                  "failure",
                  "handoff",
                  "replay",
                  "rejected",
                  "unavailable",
                  "lost",
                ].map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              value={correlationId}
              onChange={(event) => setCorrelationId(event.target.value)}
              placeholder="Correlation ID exato"
            />
            <Button variant="secondary" onClick={applyTimeline}>
              Filtrar
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {timeline.error && <ErrorState onRetry={timeline.refetch} />}
          {!timeline.error && (
            <EventTimeline events={timeline.data?.data ?? []} loading={timeline.loading} />
          )}
          {timeline.data && timeline.data.pagination.totalPages > 1 && (
            <div className="mt-4 flex items-center justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1}
                onClick={() => setPage((value) => value - 1)}
              >
                Anterior
              </Button>
              <span className="text-xs text-muted-foreground">
                Página {page} de {timeline.data.pagination.totalPages}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= timeline.data.pagination.totalPages}
                onClick={() => setPage((value) => value + 1)}
              >
                Próxima
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
