import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { Check, Sparkles, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

export const Route = createFileRoute("/pricing")({
  head: () => ({ meta: [{ title: "Planos — AI Vertical Platform" }] }),
  component: PricingPage,
});

// ── Data ──────────────────────────────────────────────────────────────────────

interface PlanFeature {
  text: string;
}

interface PricingPlan {
  id: string;
  name: string;
  price: string;
  period: string;
  description: string;
  highlight: boolean;
  badge?: string;
  features: PlanFeature[];
  cta: string;
  ctaVariant: "default" | "outline";
}

const PLANS: PricingPlan[] = [
  {
    id: "SOLO",
    name: "Solo",
    price: "R$ 197",
    period: "/mês",
    description: "Para profissionais autônomos que querem começar com IA clínica.",
    highlight: false,
    features: [
      { text: "Copiloto de Consulta (SOAP + CID-10 + Receita)" },
      { text: "Até 100 consultas/mês" },
      { text: "1 usuário" },
      { text: "RAG com documentos clínicos" },
      { text: "Suporte por e-mail" },
    ],
    cta: "Começar grátis",
    ctaVariant: "outline",
  },
  {
    id: "CLINIC",
    name: "Clínica",
    price: "R$ 597",
    period: "/mês",
    description: "Para clínicas e equipes que precisam de automação completa.",
    highlight: true,
    badge: "Mais popular",
    features: [
      { text: "Tudo do plano Solo" },
      { text: "Recepcionista Virtual (agendamento e triagem)" },
      { text: "Anamnese Pré-Consulta" },
      { text: "Follow-up Pós-Consulta" },
      { text: "Até 1.000 consultas/mês" },
      { text: "Até 10 usuários" },
      { text: "Suporte prioritário" },
    ],
    cta: "Começar grátis",
    ctaVariant: "default",
  },
  {
    id: "ENTERPRISE",
    name: "Enterprise",
    price: "R$ 1.800",
    period: "/mês",
    description: "Para redes e grupos hospitalares com requisitos avançados.",
    highlight: false,
    features: [
      { text: "Tudo do plano Clínica" },
      { text: "Agente de Faturamento (TUSS, glosas)" },
      { text: "Agente de Compliance (CFM/LGPD)" },
      { text: "Consultas ilimitadas" },
      { text: "Usuários ilimitados" },
      { text: "SLA garantido" },
      { text: "Integrações customizadas" },
      { text: "Gerente de conta dedicado" },
    ],
    cta: "Falar com vendas",
    ctaVariant: "outline",
  },
];

// ── Toast-like notification (no external dependency) ─────────────────────────

function Toast({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <div className="fixed bottom-6 right-6 z-50 flex items-center gap-3 rounded-xl border border-border bg-background px-4 py-3 shadow-lg">
      <Check className="h-4 w-4 text-emerald-500" />
      <span className="text-sm">{message}</span>
      <button
        type="button"
        onClick={onClose}
        className="ml-2 text-muted-foreground hover:text-foreground"
      >
        ×
      </button>
    </div>
  );
}

// ── Plan Card ─────────────────────────────────────────────────────────────────

function PlanCard({
  plan,
  onCta,
}: {
  plan: PricingPlan;
  onCta: (planName: string, cta: string) => void;
}) {
  return (
    <Card
      className={`relative flex flex-col rounded-2xl shadow-sm transition hover:shadow-md ${
        plan.highlight
          ? "border-2 border-foreground bg-card"
          : "border border-border/60 bg-card"
      }`}
    >
      {plan.badge && (
        <div className="absolute -top-3 left-1/2 -translate-x-1/2">
          <Badge className="rounded-full bg-foreground px-3 py-0.5 text-[10px] font-semibold text-background">
            {plan.badge}
          </Badge>
        </div>
      )}
      <CardContent className="flex flex-1 flex-col p-7">
        <div className="mb-6">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {plan.name}
          </p>
          <div className="mt-1 flex items-end gap-1">
            <span className="text-4xl font-bold tracking-tight">{plan.price}</span>
            <span className="mb-1 text-sm text-muted-foreground">{plan.period}</span>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">{plan.description}</p>
        </div>

        <ul className="mb-8 flex-1 space-y-3">
          {plan.features.map((f, i) => (
            <li key={i} className="flex items-start gap-2.5 text-sm">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
              <span>{f.text}</span>
            </li>
          ))}
        </ul>

        <Button
          variant={plan.ctaVariant}
          className="w-full"
          onClick={() => onCta(plan.name, plan.cta)}
        >
          {plan.cta}
        </Button>
      </CardContent>
    </Card>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

function PricingPage() {
  const [toast, setToast] = useState<string | null>(null);

  const handleCta = (planName: string, cta: string) => {
    if (cta === "Falar com vendas") {
      setToast(`Obrigado! Nossa equipe entrará em contato sobre o plano ${planName}.`);
    } else {
      setToast(`Iniciando período gratuito no plano ${planName}...`);
    }
    setTimeout(() => setToast(null), 5000);
  };

  return (
    <div className="min-h-screen bg-background">
      {/* Nav */}
      <nav className="flex items-center justify-between border-b border-border/60 px-6 py-4">
        <Link to="/dashboard" className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-foreground text-background">
            <Sparkles className="h-4 w-4" />
          </div>
          <span className="text-sm font-semibold tracking-tight">AI Vertical Platform</span>
        </Link>
        <Link to="/login">
          <Button size="sm" variant="outline">
            Entrar
          </Button>
        </Link>
      </nav>

      {/* Hero */}
      <section className="mx-auto max-w-3xl px-6 py-16 text-center">
        <Badge variant="outline" className="mb-4 rounded-full text-xs">
          <Zap className="mr-1.5 h-3 w-3" />
          Healthcare AI
        </Badge>
        <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">
          Planos para toda operação médica
        </h1>
        <p className="mx-auto mt-4 max-w-xl text-lg text-muted-foreground">
          Comece com o Copiloto de Consulta e escale para uma operação completa com
          agentes de recepção, anamnese, faturamento e compliance.
        </p>
      </section>

      {/* Plans */}
      <section className="mx-auto max-w-5xl px-6 pb-20">
        <div className="grid gap-6 md:grid-cols-3">
          {PLANS.map((plan) => (
            <PlanCard key={plan.id} plan={plan} onCta={handleCta} />
          ))}
        </div>

        {/* FAQ / note */}
        <div className="mt-14 rounded-2xl border border-border/60 bg-muted/30 p-8 text-center">
          <h2 className="text-lg font-semibold">Dúvidas sobre qual plano escolher?</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Todos os planos incluem período de avaliação gratuita. Sem cartão de crédito
            necessário para começar.
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-3 text-sm text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <Check className="h-4 w-4 text-emerald-500" />
              Cancelamento a qualquer momento
            </span>
            <span className="flex items-center gap-1.5">
              <Check className="h-4 w-4 text-emerald-500" />
              Dados protegidos (LGPD)
            </span>
            <span className="flex items-center gap-1.5">
              <Check className="h-4 w-4 text-emerald-500" />
              Conformidade CFM
            </span>
          </div>
        </div>
      </section>

      {/* Toast */}
      {toast && <Toast message={toast} onClose={() => setToast(null)} />}
    </div>
  );
}
