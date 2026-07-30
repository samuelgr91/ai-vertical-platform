import { createFileRoute } from "@tanstack/react-router";
import {
  AlertCircle,
  AlertTriangle,
  Briefcase,
  CheckSquare,
  DollarSign,
  FileText,
  MessageSquare,
  Users,
  Zap,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { PageHeader } from "@/components/shared/PageHeader";
import { MetricCard } from "@/components/shared/MetricCard";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useAsync } from "@/hooks/useAsync";
import { dashboardService } from "@/services/dashboardService";

export const Route = createFileRoute("/_app/dashboard")({
  head: () => ({ meta: [{ title: "Dashboard — AI Vertical Platform" }] }),
  component: DashboardPage,
});

const kindIcon = {
  case: Briefcase,
  document: FileText,
  approval: CheckSquare,
  message: MessageSquare,
};

const STATUS_COLORS: Record<string, string> = {
  Aberto: "#3b82f6",
  "Em andamento": "#f59e0b",
  Aguardando: "#8b5cf6",
  Concluído: "#10b981",
};

function formatRelative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "agora";
  if (m < 60) return `${m} min atrás`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h atrás`;
  return `${Math.floor(h / 24)}d atrás`;
}

function DashboardPage() {
  const metrics = useAsync(() => dashboardService.getMetrics());
  const activity = useAsync(() => dashboardService.getActivity());
  const charts = useAsync(() => dashboardService.getCharts());

  return (
    <div className="space-y-6">
      <PageHeader
        title="Dashboard"
        description="Visão geral da operação, IA e qualidade do atendimento."
      />

      {metrics.loading && <LoadingState variant="skeleton-cards" rows={6} />}
      {metrics.error && <ErrorState onRetry={metrics.refetch} />}
      {metrics.data && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          <MetricCard
            label="Contatos"
            value={metrics.data.contacts.toLocaleString("pt-BR")}
            icon={Users}
            hint="Total cadastrado"
          />
          <MetricCard
            label="Casos abertos"
            value={metrics.data.openCases}
            icon={Briefcase}
            hint="Estado atual"
          />
          <MetricCard
            label="Documentos indexados"
            value={metrics.data.documentsIndexed}
            icon={FileText}
            hint="RAG ativo"
          />
          <MetricCard
            label="Conversas (24h)"
            value={metrics.data.conversations24h}
            icon={MessageSquare}
            hint="Janela móvel real"
          />
          <MetricCard
            label="Aprovações pendentes"
            value={metrics.data.pendingApprovals}
            icon={CheckSquare}
            delta="Requer ação"
            trend="down"
          />
          <MetricCard
            label="Custo IA (mês)"
            value={`US$ ${metrics.data.aiCostUsd.toFixed(2)}`}
            icon={DollarSign}
            hint="Estimativa pelo consumo registrado"
          />
          <MetricCard
            label="Taxa de no-show"
            value={`${Math.round((metrics.data.noShowRate ?? 0) * 100)}%`}
            icon={AlertTriangle}
            hint="Consultas não comparecidas"
            trend={(metrics.data.noShowRate ?? 0) > 0.1 ? "down" : undefined}
          />
        </div>
      )}

      {/* Charts row */}
      {charts.data && (
        <div className="grid gap-4 lg:grid-cols-3">
          {/* Conversations area chart */}
          <Card className="rounded-xl border-border/60 shadow-sm">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-semibold">Conversas — últimos 7 dias</CardTitle>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              <ResponsiveContainer width="100%" height={180}>
                <AreaChart
                  data={charts.data.conversationsByDay}
                  margin={{ top: 4, right: 4, left: -20, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="gradConv" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.25} />
                      <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" opacity={0.4} />
                  <XAxis dataKey="day" tick={{ fontSize: 10 }} tickLine={false} axisLine={false} />
                  <YAxis
                    tick={{ fontSize: 10 }}
                    tickLine={false}
                    axisLine={false}
                    allowDecimals={false}
                  />
                  <Tooltip
                    contentStyle={{
                      fontSize: 12,
                      borderRadius: 8,
                      border: "1px solid hsl(var(--border))",
                      background: "hsl(var(--card))",
                    }}
                    labelStyle={{ color: "hsl(var(--foreground))" }}
                  />
                  <Area
                    type="monotone"
                    dataKey="conversas"
                    stroke="#3b82f6"
                    strokeWidth={2}
                    fill="url(#gradConv)"
                    dot={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>

          {/* Agent runs stacked bar chart */}
          <Card className="rounded-xl border-border/60 shadow-sm">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-semibold">Execuções de agentes — 7 dias</CardTitle>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              <ResponsiveContainer width="100%" height={180}>
                <BarChart
                  data={charts.data.agentRunsByDay}
                  margin={{ top: 4, right: 4, left: -20, bottom: 0 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" opacity={0.4} />
                  <XAxis dataKey="day" tick={{ fontSize: 10 }} tickLine={false} axisLine={false} />
                  <YAxis
                    tick={{ fontSize: 10 }}
                    tickLine={false}
                    axisLine={false}
                    allowDecimals={false}
                  />
                  <Tooltip
                    contentStyle={{
                      fontSize: 12,
                      borderRadius: 8,
                      border: "1px solid hsl(var(--border))",
                      background: "hsl(var(--card))",
                    }}
                    labelStyle={{ color: "hsl(var(--foreground))" }}
                  />
                  <Bar dataKey="concluídos" stackId="a" fill="#10b981" radius={[0, 0, 0, 0]} />
                  <Bar dataKey="pendentes" stackId="a" fill="#f59e0b" />
                  <Bar dataKey="falhos" stackId="a" fill="#ef4444" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
              <div className="mt-2 flex items-center gap-3 text-[10px] text-muted-foreground">
                <span className="flex items-center gap-1">
                  <span className="inline-block h-2 w-2 rounded-sm bg-[#10b981]" />
                  Concluídos
                </span>
                <span className="flex items-center gap-1">
                  <span className="inline-block h-2 w-2 rounded-sm bg-[#f59e0b]" />
                  Pendentes
                </span>
                <span className="flex items-center gap-1">
                  <span className="inline-block h-2 w-2 rounded-sm bg-[#ef4444]" />
                  Falhos
                </span>
              </div>
            </CardContent>
          </Card>

          {/* Cases by status horizontal bar chart */}
          <Card className="rounded-xl border-border/60 shadow-sm">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-semibold">Casos por status</CardTitle>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              <ResponsiveContainer width="100%" height={180}>
                <BarChart
                  data={charts.data.casesByStatus}
                  layout="vertical"
                  margin={{ top: 4, right: 16, left: 4, bottom: 0 }}
                >
                  <CartesianGrid
                    strokeDasharray="3 3"
                    stroke="hsl(var(--border))"
                    opacity={0.4}
                    horizontal={false}
                  />
                  <XAxis
                    type="number"
                    tick={{ fontSize: 10 }}
                    tickLine={false}
                    axisLine={false}
                    allowDecimals={false}
                  />
                  <YAxis
                    type="category"
                    dataKey="status"
                    tick={{ fontSize: 10 }}
                    tickLine={false}
                    axisLine={false}
                    width={80}
                  />
                  <Tooltip
                    contentStyle={{
                      fontSize: 12,
                      borderRadius: 8,
                      border: "1px solid hsl(var(--border))",
                      background: "hsl(var(--card))",
                    }}
                  />
                  <Bar dataKey="total" radius={[0, 4, 4, 0]}>
                    {charts.data.casesByStatus.map((entry) => (
                      <Cell key={entry.status} fill={STATUS_COLORS[entry.status] ?? "#6b7280"} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>
        </div>
      )}
      {charts.loading && <LoadingState variant="skeleton-cards" rows={1} />}

      <div className="grid gap-4 lg:grid-cols-3">
        {metrics.data && (
          <Card className="rounded-xl border-border/60 shadow-sm lg:col-span-1">
            <CardContent className="space-y-4 p-5">
              <div>
                <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Qualidade IA
                </p>
                <p className="mt-1 text-2xl font-semibold tracking-tight">
                  {metrics.data.successRate === null
                    ? "—"
                    : `${Math.round(metrics.data.successRate * 100)}%`}
                </p>
                <p className="text-xs text-muted-foreground">Taxa de sucesso nas últimas 24h</p>
              </div>
              <div className="flex items-center gap-2 rounded-lg bg-muted/50 p-3">
                <Zap className="h-4 w-4 text-muted-foreground" />
                <div className="text-sm">
                  <div className="font-medium">{metrics.data.avgLatencyMs} ms</div>
                  <div className="text-xs text-muted-foreground">Latência média</div>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                Disponibilidade, fila e incidentes são calculados com dados reais na tela Operações.
              </p>
            </CardContent>
          </Card>
        )}

        <Card className="rounded-xl border-border/60 shadow-sm lg:col-span-2">
          <CardContent className="p-5">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <p className="text-sm font-semibold">Atividade recente</p>
                <p className="text-xs text-muted-foreground">
                  Eventos da sua operação em tempo real
                </p>
              </div>
            </div>
            {activity.loading && <LoadingState variant="skeleton-rows" rows={4} />}
            {activity.error && <ErrorState onRetry={activity.refetch} />}
            {activity.data && (
              <ul className="space-y-3">
                {activity.data.map((ev) => {
                  const Icon = kindIcon[ev.kind] ?? AlertCircle;
                  return (
                    <li
                      key={ev.id}
                      className="flex items-start gap-3 rounded-lg border border-border/40 bg-card/50 p-3"
                    >
                      <div className="rounded-md bg-muted p-2">
                        <Icon className="h-4 w-4 text-muted-foreground" />
                      </div>
                      <div className="flex-1">
                        <p className="text-sm font-medium">{ev.title}</p>
                        <p className="text-xs text-muted-foreground">{ev.description}</p>
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {formatRelative(ev.timestamp)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
