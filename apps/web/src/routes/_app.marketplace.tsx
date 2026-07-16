import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  Bot,
  CheckCircle2,
  ChevronRight,
  Lock,
  Loader2,
  Sparkles,
  Stethoscope,
  Zap,
} from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAsync } from "@/hooks/useAsync";
import {
  plansService,
  PLAN_LABELS,
  PLAN_ORDER,
  type AgentTemplate,
  type TenantAgent,
} from "@/services/plansService";

export const Route = createFileRoute("/_app/marketplace")({
  head: () => ({ meta: [{ title: "Marketplace de Agentes — AI Vertical Platform" }] }),
  component: MarketplacePage,
});

// ── Helpers ─────────────────────────────────────────────────────────────────

// Mock current tenant plan — replace with real auth context when available
const MY_PLAN = "SOLO";

const PLAN_COLORS: Record<string, string> = {
  SOLO: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
  CLINIC: "bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400",
  ENTERPRISE: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
};

const SLUG_ICONS: Record<string, typeof Bot> = {
  COPILOTO_CONSULTA: Stethoscope,
  RECEPCIONISTA_VIRTUAL: Sparkles,
  ANAMNESE_PRE_CONSULTA: Bot,
  FOLLOWUP_POS_CONSULTA: Zap,
  AGENTE_FATURAMENTO: Bot,
  AGENTE_COMPLIANCE: Bot,
};

type AgentStatus = "active" | "available" | "upgrade";

function getStatus(template: AgentTemplate, myAgents: TenantAgent[], myPlan: string): AgentStatus {
  const isEnabled = myAgents.some((a) => a.templateId === template.id && a.isEnabled);
  if (isEnabled) return "active";
  const canAccess = PLAN_ORDER[myPlan] >= PLAN_ORDER[template.requiredPlan];
  return canAccess ? "available" : "upgrade";
}

// ── Agent Card ───────────────────────────────────────────────────────────────

function AgentCard({
  template,
  status,
  onActivate,
  activating,
}: {
  template: AgentTemplate;
  status: AgentStatus;
  onActivate: (slug: string) => void;
  activating: boolean;
}) {
  const Icon = SLUG_ICONS[template.slug] ?? Bot;

  return (
    <Card className="flex flex-col rounded-xl border-border/60 shadow-sm transition hover:shadow-md">
      <CardContent className="flex flex-1 flex-col p-5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-3">
            <div
              className={`flex h-9 w-9 items-center justify-center rounded-lg ${
                status === "active"
                  ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400"
                  : status === "upgrade"
                  ? "bg-muted text-muted-foreground"
                  : "bg-foreground text-background"
              }`}
            >
              <Icon className="h-4 w-4" />
            </div>
            <div>
              <p className="text-sm font-semibold">{template.name}</p>
              <p className="text-[10px] text-muted-foreground">{template.vertical}</p>
            </div>
          </div>
          <Badge
            className={`shrink-0 rounded-full text-[10px] ${PLAN_COLORS[template.requiredPlan] ?? ""}`}
            variant="outline"
          >
            {PLAN_LABELS[template.requiredPlan]}
          </Badge>
        </div>

        <p className="mt-3 flex-1 text-sm text-muted-foreground">{template.description}</p>

        <div className="mt-4 border-t border-border/40 pt-4">
          {status === "active" && (
            <div className="flex items-center gap-2 text-xs text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5" />
              Ativo
            </div>
          )}
          {status === "available" && (
            <Button
              size="sm"
              className="h-7 gap-1.5 text-xs"
              onClick={() => onActivate(template.slug)}
              disabled={activating}
            >
              {activating ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Zap className="h-3 w-3" />
              )}
              Ativar
            </Button>
          )}
          {status === "upgrade" && (
            <a href="/pricing">
              <Button
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 text-xs"
              >
                <Lock className="h-3 w-3" />
                Requer plano {PLAN_LABELS[template.requiredPlan]}
                <ChevronRight className="h-3 w-3" />
              </Button>
            </a>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

function MarketplacePage() {
  const templates = useAsync(() => plansService.getTemplates());
  const myAgents = useAsync(() => plansService.getMyAgents());
  const [localMyAgents, setLocalMyAgents] = useState<TenantAgent[]>([]);
  const [activating, setActivating] = useState<Record<string, boolean>>({});
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (myAgents.data) setLocalMyAgents(myAgents.data);
  }, [myAgents.data]);

  const handleActivate = async (slug: string) => {
    setActivating((a) => ({ ...a, [slug]: true }));
    try {
      const res = await plansService.activate(slug);
      setMessage(res.message);
      // Optimistically mark as active
      const template = templates.data?.find((t) => t.slug === slug);
      if (template) {
        const newAgent: TenantAgent = {
          id: `ta_${Date.now()}`,
          tenantId: "",
          templateId: template.id,
          isEnabled: true,
          activatedAt: new Date().toISOString(),
          template,
        };
        setLocalMyAgents((prev) => [...prev, newAgent]);
      }
      setTimeout(() => setMessage(null), 4000);
    } catch {
      // silently fail
    } finally {
      setActivating((a) => ({ ...a, [slug]: false }));
    }
  };

  const loading = templates.loading || myAgents.loading;

  // Group templates by plan
  const grouped = (templates.data ?? []).reduce<Record<string, AgentTemplate[]>>((acc, t) => {
    (acc[t.requiredPlan] ??= []).push(t);
    return acc;
  }, {});

  const planGroups = Object.keys(grouped).sort(
    (a, b) => (PLAN_ORDER[a] ?? 0) - (PLAN_ORDER[b] ?? 0),
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Marketplace de Agentes"
        description="Ative agentes de IA para sua clínica. Cada agente expande as capacidades da sua operação."
        actions={
          <a href="/pricing">
            <Button size="sm" variant="outline" className="gap-1.5">
              <Sparkles className="h-4 w-4" />
              Ver planos
            </Button>
          </a>
        }
      />

      {/* Current plan banner */}
      <div className="flex items-center gap-3 rounded-xl border border-border/60 bg-card px-4 py-3 shadow-sm">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-foreground text-background">
          <Sparkles className="h-4 w-4" />
        </div>
        <div>
          <p className="text-sm font-medium">
            Plano atual:{" "}
            <span className="font-semibold">{PLAN_LABELS[MY_PLAN] ?? MY_PLAN}</span>
          </p>
          <p className="text-xs text-muted-foreground">
            Para acessar mais agentes, faça upgrade do seu plano.
          </p>
        </div>
        <a href="/pricing" className="ml-auto">
          <Button size="sm" variant="outline" className="gap-1.5 text-xs">
            Comparar planos
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </a>
      </div>

      {/* Success message */}
      {message && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-700 dark:border-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-400">
          <CheckCircle2 className="h-4 w-4" />
          {message}
        </div>
      )}

      {loading && <LoadingState variant="skeleton-cards" rows={6} />}

      {!loading && planGroups.length === 0 && (
        <p className="py-10 text-center text-sm text-muted-foreground">
          Nenhum agente disponível no momento.
        </p>
      )}

      {!loading &&
        planGroups.map((plan) => (
          <div key={plan}>
            <div className="mb-3 flex items-center gap-2">
              <h2 className="text-sm font-semibold">Plano {PLAN_LABELS[plan]}</h2>
              <Badge
                className={`rounded-full text-[10px] ${PLAN_COLORS[plan] ?? ""}`}
                variant="outline"
              >
                {PLAN_LABELS[plan]}
              </Badge>
            </div>
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {(grouped[plan] ?? []).map((template) => (
                <AgentCard
                  key={template.id}
                  template={template}
                  status={getStatus(template, localMyAgents, MY_PLAN)}
                  onActivate={handleActivate}
                  activating={!!activating[template.slug]}
                />
              ))}
            </div>
          </div>
        ))}
    </div>
  );
}
