import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  Bot, CheckCircle2, Clock, Loader2, Play, Plus,
  Shield, ShieldOff, Wrench, XCircle,
} from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { EmptyState } from "@/components/shared/EmptyState";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useAsync } from "@/hooks/useAsync";
import {
  agentService,
  type Agent,
  type AgentRun,
  type CreateAgentInput,
} from "@/services/agentService";

export const Route = createFileRoute("/_app/agents")({
  head: () => ({ meta: [{ title: "Agentes — AI Vertical Platform" }] }),
  component: AgentsPage,
});

const TOOL_OPTIONS = ["rag_search", "get_documents", "schedule", "send_message", "search_contacts"];

const runStatusConfig: Record<AgentRun["status"], { label: string; icon: typeof CheckCircle2; color: string }> = {
  completed: { label: "Concluído", icon: CheckCircle2, color: "text-emerald-500" },
  failed: { label: "Falhou", icon: XCircle, color: "text-rose-500" },
  awaiting_approval: { label: "Aguardando", icon: Clock, color: "text-amber-500" },
  running: { label: "Executando", icon: Loader2, color: "text-blue-500" },
};

function relTime(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "agora";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

// ── Create Agent Dialog ─────────────────────────────────────────────────────

function CreateAgentDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onCreated: (a: Agent) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<CreateAgentInput>({
    name: "",
    agentType: "",
    description: "",
    instructions: "",
    allowedTools: [],
    forbiddenActions: [],
    approvalRequired: false,
  });
  const [forbidden, setForbidden] = useState("");

  const toggleTool = (tool: string) => {
    setForm((f) => ({
      ...f,
      allowedTools: f.allowedTools?.includes(tool)
        ? f.allowedTools.filter((t) => t !== tool)
        : [...(f.allowedTools ?? []), tool],
    }));
  };

  const handleSubmit = async () => {
    if (!form.name.trim() || !form.agentType.trim()) return;
    setSaving(true);
    try {
      const dto: CreateAgentInput = {
        ...form,
        forbiddenActions: forbidden.split(",").map((s) => s.trim()).filter(Boolean),
      };
      const agent = await agentService.create(dto);
      onCreated(agent);
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Criar agente</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-2">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Nome *</Label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Ex: Recepção" />
            </div>
            <div className="space-y-1.5">
              <Label>Tipo *</Label>
              <Input value={form.agentType} onChange={(e) => setForm({ ...form, agentType: e.target.value })} placeholder="Ex: atendimento" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Descrição</Label>
            <Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Função do agente" />
          </div>
          <div className="space-y-1.5">
            <Label>Instruções do sistema</Label>
            <Textarea
              value={form.instructions}
              onChange={(e) => setForm({ ...form, instructions: e.target.value })}
              placeholder="Você é um assistente de recepção médica…"
              className="min-h-[80px] resize-none text-sm"
            />
          </div>
          <div className="space-y-1.5">
            <Label className="flex items-center gap-1"><Wrench className="h-3 w-3" /> Tools permitidas</Label>
            <div className="flex flex-wrap gap-2">
              {TOOL_OPTIONS.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => toggleTool(t)}
                  className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${form.allowedTools?.includes(t) ? "border-foreground bg-foreground text-background" : "border-border text-muted-foreground hover:border-foreground/50"}`}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <Label className="flex items-center gap-1"><ShieldOff className="h-3 w-3" /> Ações proibidas (separadas por vírgula)</Label>
            <Input value={forbidden} onChange={(e) => setForbidden(e.target.value)} placeholder="diagnose, prescribe" />
          </div>
          <div className="flex items-center justify-between rounded-lg border border-border/60 p-3">
            <div>
              <p className="text-sm font-medium">Aprovação obrigatória</p>
              <p className="text-xs text-muted-foreground">Respostas aguardam revisão humana</p>
            </div>
            <Switch
              checked={form.approvalRequired ?? false}
              onCheckedChange={(v) => setForm({ ...form, approvalRequired: v })}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button onClick={handleSubmit} disabled={saving || !form.name.trim() || !form.agentType.trim()}>
            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Criar agente
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Run Agent Dialog ────────────────────────────────────────────────────────

function RunAgentDialog({
  agent,
  onClose,
  onRan,
}: {
  agent: Agent | null;
  onClose: () => void;
  onRan: (run: AgentRun) => void;
}) {
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<AgentRun | null>(null);

  useEffect(() => {
    if (!agent) { setInput(""); setResult(null); }
  }, [agent]);

  const handleRun = async () => {
    if (!agent || !input.trim()) return;
    setRunning(true);
    try {
      const run = await agentService.triggerRun(agent.id, input.trim());
      setResult(run);
      onRan(run);
    } finally {
      setRunning(false);
    }
  };

  if (!agent) return null;

  return (
    <Dialog open={!!agent} onOpenChange={() => onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Bot className="h-4 w-4" />
            Executar — {agent.name}
          </DialogTitle>
        </DialogHeader>
        {!result ? (
          <>
            <div className="space-y-1.5 py-2">
              <Label>Entrada do agente</Label>
              <Textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Ex: Qual o horário disponível para amanhã?"
                className="min-h-[80px] resize-none text-sm"
                disabled={running}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>Cancelar</Button>
              <Button onClick={handleRun} disabled={running || !input.trim()}>
                {running ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Play className="mr-2 h-4 w-4" />}
                {running ? "Executando…" : "Executar"}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <div className="space-y-3 py-2">
              <div className="rounded-lg bg-muted/50 p-3 text-sm">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1">Entrada</p>
                <p>{result.input}</p>
              </div>
              <div className="rounded-lg bg-muted/50 p-3 text-sm">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1">Resposta</p>
                <p className="whitespace-pre-wrap">{result.output ?? "Sem resposta."}</p>
              </div>
              <div className="flex items-center gap-4 text-xs text-muted-foreground">
                {result.tokensUsed && <span>{result.tokensUsed} tokens</span>}
                {result.latencyMs && <span>{result.latencyMs} ms</span>}
                <StatusBadge
                  label={runStatusConfig[result.status]?.label ?? result.status}
                  tone={result.status === "completed" ? "success" : result.status === "failed" ? "danger" : result.status === "awaiting_approval" ? "warning" : "info"}
                />
              </div>
            </div>
            <DialogFooter>
              <Button onClick={onClose}>Fechar</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ── Runs Table ──────────────────────────────────────────────────────────────

function RunsTab({ extraRun }: { extraRun: AgentRun | null }) {
  const runs = useAsync(() => agentService.getRuns());
  const [localRuns, setLocalRuns] = useState<AgentRun[]>([]);

  useEffect(() => { if (runs.data) setLocalRuns(runs.data); }, [runs.data]);
  useEffect(() => { if (extraRun) setLocalRuns((prev) => [extraRun, ...prev.filter((r) => r.id !== extraRun.id)]); }, [extraRun]);

  return (
    <div>
      {runs.loading && <LoadingState variant="skeleton-rows" rows={6} />}
      {runs.error && <ErrorState onRetry={runs.refetch} />}
      {!runs.loading && localRuns.length === 0 && (
        <EmptyState icon={Bot} title="Sem execuções" description="Nenhuma execução registrada ainda." />
      )}
      {localRuns.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border/60">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border/60 bg-muted/40">
                <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground">Agente</th>
                <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground">Status</th>
                <th className="hidden px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground md:table-cell">Entrada</th>
                <th className="hidden px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground lg:table-cell">Tokens</th>
                <th className="hidden px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground lg:table-cell">Latência</th>
                <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">Quando</th>
              </tr>
            </thead>
            <tbody>
              {localRuns.map((r, i) => {
                const cfg = runStatusConfig[r.status] ?? runStatusConfig.completed;
                const Icon = cfg.icon;
                return (
                  <tr key={r.id} className={`border-b border-border/40 transition-colors hover:bg-muted/30 ${i % 2 === 0 ? "" : "bg-muted/10"}`}>
                    <td className="px-4 py-3 font-medium">{r.agentName}</td>
                    <td className="px-4 py-3">
                      <span className={`flex items-center gap-1.5 text-xs ${cfg.color}`}>
                        <Icon className={`h-3.5 w-3.5 ${r.status === "running" ? "animate-spin" : ""}`} />
                        {cfg.label}
                      </span>
                    </td>
                    <td className="hidden max-w-[220px] truncate px-4 py-3 text-muted-foreground md:table-cell">
                      {r.input}
                    </td>
                    <td className="hidden px-4 py-3 text-right text-muted-foreground lg:table-cell">
                      {r.tokensUsed ?? "—"}
                    </td>
                    <td className="hidden px-4 py-3 text-right text-muted-foreground lg:table-cell">
                      {r.latencyMs ? `${r.latencyMs} ms` : "—"}
                    </td>
                    <td className="px-4 py-3 text-right text-muted-foreground">{relTime(r.createdAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── Main Page ───────────────────────────────────────────────────────────────

function AgentsPage() {
  const { data, loading, error, refetch } = useAsync(() => agentService.list());
  const [localAgents, setLocalAgents] = useState<Agent[]>([]);
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [createOpen, setCreateOpen] = useState(false);
  const [runTarget, setRunTarget] = useState<Agent | null>(null);
  const [latestRun, setLatestRun] = useState<AgentRun | null>(null);

  useEffect(() => { if (data) setLocalAgents(data); }, [data]);

  async function toggle(a: Agent) {
    setPending((p) => ({ ...p, [a.id]: true }));
    const next = a.status === "active" ? "paused" : "active";
    await agentService.update(a.id, { status: next });
    setLocalAgents((prev) => prev.map((ag) => ag.id === a.id ? { ...ag, status: next } : ag));
    setPending((p) => ({ ...p, [a.id]: false }));
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Agentes"
        description="Gerencie os agentes, acompanhe execuções e dispare runs manuais."
        actions={
          <Button size="sm" className="gap-1.5" onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" />
            Criar agente
          </Button>
        }
      />

      <Tabs defaultValue="agents">
        <TabsList>
          <TabsTrigger value="agents">Agentes</TabsTrigger>
          <TabsTrigger value="runs">Execuções</TabsTrigger>
        </TabsList>

        <TabsContent value="agents" className="mt-4">
          {loading && <LoadingState variant="skeleton-cards" rows={6} />}
          {error && <ErrorState onRetry={refetch} />}
          {!loading && localAgents.length === 0 && (
            <EmptyState icon={Bot} title="Nenhum agente configurado" description="Crie o primeiro agente acima." />
          )}
          {localAgents.length > 0 && (
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {localAgents.map((a) => (
                <Card key={a.id} className="flex flex-col rounded-xl border-border/60 shadow-sm transition hover:shadow-md">
                  <CardContent className="flex flex-1 flex-col p-5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-3">
                        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-foreground text-background">
                          <Bot className="h-4 w-4" />
                        </div>
                        <div>
                          <p className="text-sm font-semibold">{a.name}</p>
                          <p className="text-xs text-muted-foreground">{a.type}</p>
                        </div>
                      </div>
                      <StatusBadge
                        label={a.status === "active" ? "Ativo" : a.status === "paused" ? "Pausado" : "Rascunho"}
                        tone={a.status === "active" ? "success" : a.status === "paused" ? "neutral" : "info"}
                      />
                    </div>

                    <p className="mt-3 text-sm text-muted-foreground">{a.description}</p>

                    <div className="mt-4 grid grid-cols-2 gap-3 rounded-lg bg-muted/40 p-3 text-center">
                      <div>
                        <p className="text-lg font-semibold tracking-tight">{a.runs24h}</p>
                        <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Runs 24h</p>
                      </div>
                      <div>
                        <p className="text-lg font-semibold tracking-tight">{Math.round(a.successRate * 100)}%</p>
                        <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Sucesso</p>
                      </div>
                    </div>

                    <div className="mt-4 space-y-2">
                      <div>
                        <p className="mb-1 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                          <Wrench className="h-3 w-3" /> Tools permitidas
                        </p>
                        <div className="flex flex-wrap gap-1">
                          {a.allowedTools.map((t) => (
                            <Badge key={t} variant="secondary" className="rounded-full text-[10px]">{t}</Badge>
                          ))}
                        </div>
                      </div>
                      {a.forbiddenActions.length > 0 && (
                        <div>
                          <p className="mb-1 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                            <ShieldOff className="h-3 w-3" /> Ações proibidas
                          </p>
                          <div className="flex flex-wrap gap-1">
                            {a.forbiddenActions.map((t) => (
                              <Badge key={t} variant="outline" className="rounded-full border-rose-500/30 text-[10px] text-rose-700 dark:text-rose-300">{t}</Badge>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="mt-auto flex items-center justify-between gap-2 border-t border-border/40 pt-4">
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        {a.approvalRequired ? (
                          <><Shield className="h-3.5 w-3.5" /> Aprovação obrigatória</>
                        ) : (
                          "Sem aprovação"
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 gap-1.5 text-xs"
                          disabled={a.status !== "active"}
                          onClick={() => setRunTarget(a)}
                        >
                          <Play className="h-3 w-3" />
                          Executar
                        </Button>
                        <Switch
                          checked={a.status === "active"}
                          disabled={pending[a.id]}
                          onCheckedChange={() => toggle(a)}
                        />
                      </div>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="runs" className="mt-4">
          <RunsTab extraRun={latestRun} />
        </TabsContent>
      </Tabs>

      <CreateAgentDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(a) => setLocalAgents((prev) => [...prev, a])}
      />

      <RunAgentDialog
        agent={runTarget}
        onClose={() => setRunTarget(null)}
        onRan={(run) => { setLatestRun(run); setRunTarget(null); }}
      />
    </div>
  );
}
