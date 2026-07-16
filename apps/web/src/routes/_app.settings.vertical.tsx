import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  Bot,
  CheckCircle2,
  FileText,
  Loader2,
  Phone,
  Shield,
  Sparkles,
  Trash2,
  Plus,
} from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { useAsync } from "@/hooks/useAsync";
import { tenantService } from "@/services/tenantService";
import { authService } from "@/services/authService";
import { toast } from "sonner";
import type { Vertical } from "@/services/authService";

export const Route = createFileRoute("/_app/settings/vertical")({
  head: () => ({ meta: [{ title: "Vertical Packs — AI Vertical Platform" }] }),
  component: VerticalPackPage,
});

function VerticalPackPage() {
  const { data: packs, loading, error, refetch } = useAsync(() => tenantService.listPacks());
  const { data: settings, loading: settingsLoading, refetch: refetchSettings } = useAsync(() =>
    tenantService.getSettings()
  );

  const active = (settings?.vertical ?? authService.getSession()?.user.tenant.vertical) as Vertical | undefined;
  const allowedPhones: string[] = settings?.whatsappConfig?.allowedPhones ?? [];

  const [activating, setActivating] = useState<Vertical | null>(null);

  const handleActivate = async (vertical: Vertical) => {
    setActivating(vertical);
    try {
      await tenantService.updateSettings({ vertical } as never);
      toast.success(`Vertical ${vertical} ativada. Recarregando sessão...`);
      // Give the API 500ms to commit, then reload so JWT/session reflects new vertical
      setTimeout(() => window.location.reload(), 600);
    } catch {
      toast.error("Erro ao trocar vertical. Tente novamente.");
    } finally {
      setActivating(null);
    }
  };

  return (
    <div className="space-y-8">
      <PageHeader
        title="Vertical Packs"
        description="Cada pack define agentes, tipos de documentos e regras de segurança. Trocar de pack muda qual bot responde no WhatsApp."
      />

      {(loading || settingsLoading) && <LoadingState variant="skeleton-cards" rows={5} />}
      {error && <ErrorState onRetry={refetch} />}

      {packs && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {packs.map((p) => {
            const isActive = p.vertical === active;
            const isActivating = activating === p.vertical;
            return (
              <Card
                key={p.vertical}
                className={`flex flex-col rounded-xl border-border/60 shadow-sm transition hover:shadow-md ${isActive ? "ring-2 ring-emerald-500/40" : ""}`}
              >
                <CardContent className="flex flex-1 flex-col p-5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <div className={`flex h-9 w-9 items-center justify-center rounded-lg ${isActive ? "bg-emerald-600" : "bg-foreground"} text-background`}>
                        <Sparkles className="h-4 w-4" />
                      </div>
                      <div>
                        <p className="text-sm font-semibold">{p.label}</p>
                        <p className="text-[10px] uppercase tracking-wider text-muted-foreground">{p.vertical}</p>
                      </div>
                    </div>
                    {isActive && (
                      <Badge className="gap-1 rounded-full bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300">
                        <CheckCircle2 className="h-3 w-3" />
                        Ativo
                      </Badge>
                    )}
                  </div>

                  <p className="mt-3 text-sm text-muted-foreground">{p.description}</p>

                  <div className="mt-4 space-y-3">
                    <Section icon={Bot} label="Agentes" items={p.agents} />
                    <Section icon={FileText} label="Tipos de documento" items={p.documentTypes} />
                    <Section icon={Shield} label="Regras de segurança" items={p.safetyRules} danger />
                  </div>

                  <div className="mt-auto pt-5">
                    <Button
                      className="w-full"
                      variant={isActive ? "outline" : "default"}
                      disabled={isActive || isActivating}
                      onClick={() => void handleActivate(p.vertical)}
                    >
                      {isActivating ? (
                        <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Ativando...</>
                      ) : isActive ? (
                        "Pack ativo"
                      ) : (
                        "Ativar pack"
                      )}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* ── Phone whitelist ──────────────────────────────────────────────── */}
      <PhoneWhitelistCard
        phones={allowedPhones}
        waEnabled={settings?.whatsappConfig?.enabled ?? false}
        onSave={async (phones) => {
          // Backend deep-merges whatsappConfig, so sending only allowedPhones is safe
          await tenantService.updateSettings({ whatsappConfig: { allowedPhones: phones } as never });
          await refetchSettings();
          toast.success("Lista de números atualizada.");
        }}
      />
    </div>
  );
}

// ── Phone whitelist card ──────────────────────────────────────────────────────

function PhoneWhitelistCard({
  phones,
  waEnabled,
  onSave,
}: {
  phones: string[];
  waEnabled: boolean;
  onSave: (phones: string[]) => Promise<void>;
}) {
  const [list, setList] = useState<string[]>(phones);
  const [input, setInput] = useState("");
  const [saving, setSaving] = useState(false);

  // Sync if parent reloads
  useState(() => { setList(phones); });

  const normalise = (raw: string) => raw.replace(/\D/g, "");

  const add = () => {
    const n = normalise(input);
    if (!n || list.includes(n)) { setInput(""); return; }
    setList((prev) => [...prev, n]);
    setInput("");
  };

  const remove = (p: string) => setList((prev) => prev.filter((x) => x !== p));

  const save = async () => {
    setSaving(true);
    try { await onSave(list); } finally { setSaving(false); }
  };

  const isDirty = JSON.stringify(list.sort()) !== JSON.stringify([...phones].sort());

  return (
    <Card className="rounded-xl border-border/60 shadow-sm">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-sm font-semibold">
          <Phone className="h-4 w-4" />
          Whitelist de números — acesso ao bot
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          {list.length === 0
            ? "Sem restrição — qualquer número que enviar mensagem recebe resposta do bot."
            : `Apenas os ${list.length} número(s) abaixo têm acesso ao bot.`}
          {!waEnabled && (
            <span className="ml-1 text-amber-600">(WhatsApp desativado nas configurações do tenant)</span>
          )}
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Add number */}
        <div className="flex gap-2">
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && add()}
            placeholder="Ex: 5531999990000 (somente dígitos, com DDI)"
            className="font-mono text-sm"
          />
          <Button type="button" size="icon" variant="outline" onClick={add} title="Adicionar">
            <Plus className="h-4 w-4" />
          </Button>
        </div>

        {/* List */}
        {list.length > 0 ? (
          <div className="divide-y divide-border/40 rounded-lg border border-border/60">
            {list.map((p) => (
              <div key={p} className="flex items-center justify-between px-3 py-2">
                <span className="font-mono text-sm">+{p}</span>
                <button
                  type="button"
                  onClick={() => remove(p)}
                  className="text-muted-foreground hover:text-destructive"
                  title="Remover"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-border/60 py-6 text-center text-xs text-muted-foreground">
            Nenhum número na whitelist — todos os números têm acesso
          </div>
        )}

        <Button
          onClick={() => void save()}
          disabled={!isDirty || saving}
          size="sm"
          className="w-full"
        >
          {saving ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Salvando...</> : "Salvar whitelist"}
        </Button>
      </CardContent>
    </Card>
  );
}

// ── Section helper ────────────────────────────────────────────────────────────

function Section({
  icon: Icon,
  label,
  items,
  danger,
}: {
  icon: typeof Bot;
  label: string;
  items: string[];
  danger?: boolean;
}) {
  return (
    <div>
      <p className="mb-1.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon className="h-3 w-3" />
        {label}
      </p>
      <div className="flex flex-wrap gap-1">
        {items.map((i) => (
          <Badge
            key={i}
            variant="outline"
            className={
              danger
                ? "rounded-full border-rose-500/30 text-[10px] text-rose-700 dark:text-rose-300"
                : "rounded-full text-[10px]"
            }
          >
            {i}
          </Badge>
        ))}
      </div>
    </div>
  );
}
