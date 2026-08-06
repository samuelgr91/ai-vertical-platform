import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  Bot,
  Check,
  Copy,
  ExternalLink,
  GraduationCap,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Stethoscope,
  Trash2,
  Unlink,
} from "lucide-react";
import { API_URL } from "@/services/api";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAsync } from "@/hooks/useAsync";
import {
  tenantService,
  type CalendarProvider,
  type GoogleCalendarStatus,
  type TenantSettings,
} from "@/services/tenantService";
import { Badge } from "@/components/ui/badge";
import {
  professionalsService,
  type Professional,
  type ProfessionalCalendarStatus,
  type WorkingHours,
  type WorkingInterval,
} from "@/services/professionalsService";

export const Route = createFileRoute("/_app/settings/tenant")({
  head: () => ({ meta: [{ title: "Configurações do tenant — AI Vertical Platform" }] }),
  component: TenantSettingsPage,
});

function TenantSettingsPage() {
  const { data, loading, error, refetch } = useAsync(() => tenantService.getSettings());
  const [form, setForm] = useState<TenantSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);

  useEffect(() => {
    if (data && !form) setForm(data);
  }, [data, form]);

  async function save() {
    if (!form) return;
    setSaving(true);
    await tenantService.updateSettings(form);
    setSaving(false);
    setSavedAt(new Date());
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Configurações do tenant"
        description="Identidade, tom de voz, regras de aprovação e canais habilitados deste tenant."
      />

      {loading && <LoadingState variant="skeleton-cards" rows={2} />}
      {error && <ErrorState onRetry={refetch} />}

      {form && (
        <div className="space-y-4">
          <div className="grid gap-4 lg:grid-cols-3">
            <Card className="rounded-xl border-border/60 shadow-sm lg:col-span-2">
              <CardContent className="space-y-5 p-6">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="name">Nome do tenant</Label>
                    <Input
                      id="name"
                      value={form.name}
                      onChange={(e) => setForm({ ...form, name: e.target.value })}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="slug">Slug</Label>
                    <Input
                      id="slug"
                      value={form.slug}
                      onChange={(e) => setForm({ ...form, slug: e.target.value })}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="tone">Tom de voz</Label>
                  <Textarea
                    id="tone"
                    rows={3}
                    value={form.toneOfVoice}
                    onChange={(e) => setForm({ ...form, toneOfVoice: e.target.value })}
                  />
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="hours">Horário de atendimento</Label>
                    <Input
                      id="hours"
                      value={form.businessHours}
                      onChange={(e) => setForm({ ...form, businessHours: e.target.value })}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>Nível de aprovação</Label>
                    <Select
                      value={form.approvalThreshold}
                      onValueChange={(v: "low" | "medium" | "high") =>
                        setForm({ ...form, approvalThreshold: v })
                      }
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="low">Baixo — só ações críticas</SelectItem>
                        <SelectItem value="medium">Médio — equilíbrio</SelectItem>
                        <SelectItem value="high">Alto — máxima cautela</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="flex items-center justify-between border-t border-border/40 pt-4">
                  <p className="text-xs text-muted-foreground">
                    {savedAt
                      ? `Salvo às ${savedAt.toLocaleTimeString("pt-BR")}`
                      : "Alterações não salvas"}
                  </p>
                  <Button onClick={save} disabled={saving}>
                    {saving ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <Save className="mr-2 h-4 w-4" />
                    )}
                    Salvar alterações
                  </Button>
                </div>
              </CardContent>
            </Card>

            <Card className="rounded-xl border-border/60 shadow-sm">
              <CardContent className="space-y-5 p-6">
                <div>
                  <p className="text-sm font-semibold">Canais habilitados</p>
                  <p className="text-xs text-muted-foreground">Onde os agentes podem operar</p>
                </div>
                <ChannelToggle
                  label="WhatsApp"
                  value={form.enabledChannels.whatsapp}
                  onChange={(v) =>
                    setForm({ ...form, enabledChannels: { ...form.enabledChannels, whatsapp: v } })
                  }
                />
                <ChannelToggle
                  label="E-mail"
                  value={form.enabledChannels.email}
                  onChange={(v) =>
                    setForm({ ...form, enabledChannels: { ...form.enabledChannels, email: v } })
                  }
                />
                <ChannelToggle
                  label="Calendário"
                  value={form.enabledChannels.calendar}
                  onChange={(v) =>
                    setForm({ ...form, enabledChannels: { ...form.enabledChannels, calendar: v } })
                  }
                />
              </CardContent>
            </Card>
          </div>

          {/* WhatsApp Integration Card */}
          <WhatsAppConfigCard form={form} setForm={setForm} />

          {/* Save button for main settings */}
          <div className="flex items-center gap-3">
            <Button onClick={save} disabled={saving} size="sm">
              {saving ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="mr-1.5 h-3.5 w-3.5" />
              )}
              Salvar configurações
            </Button>
            {savedAt && (
              <span className="flex items-center gap-1 text-xs text-emerald-600">
                <Check className="h-3.5 w-3.5" />
                Salvo às{" "}
                {savedAt.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}
              </span>
            )}
          </div>

          {/* Google Calendar Card */}
          <GoogleCalendarCard />

          {/* Per-professional Google Calendar */}
          <ProfessionalCalendarCard />

          {/* Per-professional working hours + slot duration */}
          <ProfessionalScheduleCard />
        </div>
      )}
    </div>
  );
}

function WhatsAppConfigCard({
  form,
  setForm,
}: {
  form: import("@/services/tenantService").TenantSettings;
  setForm: (v: import("@/services/tenantService").TenantSettings) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const publicBase = import.meta.env.VITE_PUBLIC_URL ?? API_URL.replace(/\/api$/, "");
  const webhookUrl = `${publicBase}/api/webhooks/whatsapp/${form.slug}`;

  const set = (field: string, value: string | boolean) =>
    setForm({ ...form, whatsappConfig: { ...form.whatsappConfig, [field]: value } });

  const copy = () => {
    navigator.clipboard.writeText(webhookUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const saveWhatsApp = async () => {
    setSaving(true);
    await tenantService.updateSettings({ whatsappConfig: form.whatsappConfig });
    setSaving(false);
    setSavedAt(new Date());
  };

  const vertical = form.vertical as string;
  const botLabel =
    vertical === "education"
      ? {
          icon: GraduationCap,
          label: "Tutor de Inglês",
          color: "text-sky-600 bg-sky-500/10 border-sky-500/30",
        }
      : vertical === "healthcare"
        ? {
            icon: Stethoscope,
            label: "Recepcionista Clínica",
            color: "text-emerald-700 bg-emerald-500/10 border-emerald-500/30",
          }
        : {
            icon: Bot,
            label: vertical,
            color: "text-muted-foreground bg-muted/40 border-border/60",
          };

  return (
    <Card className="rounded-xl border-border/60 shadow-sm">
      <CardContent className="p-6 space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm font-semibold">Integração WhatsApp</p>
            <p className="text-xs text-muted-foreground">WhatsApp Business Cloud API (Meta)</p>
          </div>
          <Switch
            checked={form.whatsappConfig.enabled}
            onCheckedChange={(v) => set("enabled", v)}
          />
        </div>

        {/* Active bot indicator */}
        <div className="flex items-center justify-between rounded-lg border border-border/50 bg-muted/30 px-3 py-2">
          <div className="flex items-center gap-2">
            <botLabel.icon className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="text-xs text-muted-foreground">Bot ativo neste número:</span>
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${botLabel.color}`}
            >
              {botLabel.label}
            </span>
          </div>
          <Link
            to="/settings/vertical"
            className="text-[10px] text-primary underline-offset-2 hover:underline"
          >
            Trocar bot →
          </Link>
        </div>

        <div className="space-y-1.5">
          <Label>URL do Webhook (somente leitura)</Label>
          <div className="flex gap-2">
            <Input value={webhookUrl} readOnly className="font-mono text-xs bg-muted/50" />
            <Button type="button" variant="outline" size="icon" onClick={copy} className="shrink-0">
              {copied ? (
                <Check className="h-4 w-4 text-emerald-500" />
              ) : (
                <Copy className="h-4 w-4" />
              )}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Cole esta URL no painel Meta for Developers → Webhook → Edit.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Phone Number ID</Label>
            <Input
              value={form.whatsappConfig.phoneNumberId}
              onChange={(e) => set("phoneNumberId", e.target.value)}
              placeholder="123456789012345"
            />
          </div>
          <div className="space-y-1.5">
            <Label>WABA ID</Label>
            <Input
              value={form.whatsappConfig.wabaId}
              onChange={(e) => set("wabaId", e.target.value)}
              placeholder="987654321098765"
            />
          </div>
          <div className="space-y-1.5">
            <Label>API Token</Label>
            <Input
              type="password"
              value={form.whatsappConfig.apiToken}
              onChange={(e) => set("apiToken", e.target.value)}
              placeholder="EAAxxxxx..."
            />
            <p className="text-xs text-muted-foreground">
              Token de acesso permanente gerado no Meta for Developers.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label>Verify Token</Label>
            <Input
              value={form.whatsappConfig.verifyToken}
              onChange={(e) => set("verifyToken", e.target.value)}
              placeholder="meu-token-secreto"
            />
            <p className="text-xs text-muted-foreground">
              String que você define — deve ser igual à configurada no painel Meta.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <Button onClick={saveWhatsApp} disabled={saving} size="sm">
            {saving ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="mr-1.5 h-3.5 w-3.5" />
            )}
            Salvar integração
          </Button>
          {savedAt && (
            <span className="flex items-center gap-1 text-xs text-emerald-600">
              <Check className="h-3.5 w-3.5" />
              Salvo às {savedAt.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

const GoogleIcon = () => (
  <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none">
    <path
      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
      fill="#4285F4"
    />
    <path
      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
      fill="#34A853"
    />
    <path
      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"
      fill="#FBBC05"
    />
    <path
      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
      fill="#EA4335"
    />
  </svg>
);

function CalendarPickerInline({
  calendars,
  selectedId,
  onSelect,
}: {
  calendars: { id: string; name: string; primary: boolean }[];
  selectedId: string | null;
  onSelect: (cal: { id: string; name: string }) => void;
}) {
  if (!calendars.length) return null;
  return (
    <div className="space-y-1 pt-2 border-t border-border/40">
      <p className="text-xs text-muted-foreground pb-1">Selecione o calendário:</p>
      {calendars.map((cal) => (
        <button
          key={cal.id}
          onClick={() => onSelect(cal)}
          className={`w-full text-left rounded-md px-3 py-2 text-sm flex items-center justify-between transition-colors
            ${selectedId === cal.id ? "bg-primary/10 text-primary font-medium" : "hover:bg-muted"}`}
        >
          <span>
            {cal.name}
            {cal.primary && " ★"}
          </span>
          {selectedId === cal.id && <Check className="h-3.5 w-3.5" />}
        </button>
      ))}
    </div>
  );
}

function GoogleCalendarCard() {
  const [status, setStatus] = useState<{
    provider: CalendarProvider;
    google: GoogleCalendarStatus;
  } | null>(null);
  const [calendars, setCalendars] = useState<{ id: string; name: string; primary: boolean }[]>([]);
  const [loadingCalendars, setLoadingCalendars] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    tenantService
      .getCalendarStatus()
      .then(setStatus)
      .catch(() => {});
  }, []);

  async function handleSetProvider(provider: CalendarProvider) {
    if (!status) return;
    setSaving(true);
    await tenantService.setCalendarProvider(provider);
    setStatus({ ...status, provider });
    setSaving(false);
  }

  async function loadCalendars() {
    setLoadingCalendars(true);
    try {
      setCalendars(await tenantService.listGoogleCalendars());
    } catch {
      setCalendars([]);
    }
    setLoadingCalendars(false);
  }

  async function handleSelectCalendar(cal: { id: string; name: string }) {
    setSaving(true);
    await tenantService.selectGoogleCalendar(cal.id, cal.name);
    setStatus(await tenantService.getCalendarStatus());
    setSaving(false);
  }

  async function handleDisconnect() {
    setSaving(true);
    await tenantService.disconnectGoogle();
    setStatus(await tenantService.getCalendarStatus());
    setCalendars([]);
    setSaving(false);
  }

  const isConnected = status?.google.connected ?? false;

  return (
    <Card className="rounded-xl border-border/60 shadow-sm">
      <CardContent className="p-6 space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm font-semibold">Agenda da clínica (padrão)</p>
            <p className="text-xs text-muted-foreground">
              Calendário padrão para médicos sem agenda própria
            </p>
          </div>
          {saving && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
        </div>

        <div className="space-y-1.5">
          <Label>Provedor de agenda</Label>
          <Select
            value={status?.provider ?? "internal"}
            onValueChange={(v) => handleSetProvider(v as CalendarProvider)}
            disabled={!status}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="internal">Agenda interna (sistema)</SelectItem>
              <SelectItem value="google" disabled={!isConnected}>
                Google Calendar{!isConnected ? " — conecte primeiro" : ""}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="rounded-lg border border-border/60 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <GoogleIcon />
              <span className="text-sm font-medium">Google Calendar da clínica</span>
            </div>
            {isConnected ? (
              <Badge variant="secondary" className="text-emerald-600 bg-emerald-50">
                Conectado
              </Badge>
            ) : (
              <Badge variant="outline" className="text-muted-foreground">
                Desconectado
              </Badge>
            )}
          </div>

          {isConnected && (
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>
                {status?.google.connectedEmail && (
                  <>
                    Conta: <strong>{status.google.connectedEmail}</strong> ·{" "}
                  </>
                )}
                {status?.google.calendarName ? (
                  <>
                    Calendário: <strong>{status.google.calendarName}</strong>
                  </>
                ) : (
                  "Nenhum calendário selecionado"
                )}
              </p>
              <p className={status?.google.syncHealthy ? "text-emerald-600" : "text-amber-600"}>
                {status?.google.syncHealthy
                  ? "Sincronização ativa"
                  : "Sincronização aguardando recuperação"}
                {status?.google.lastSyncedAt
                  ? ` · última leitura ${new Date(status.google.lastSyncedAt).toLocaleString("pt-BR")}`
                  : " · primeira leitura pendente"}
              </p>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            {!isConnected ? (
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  window.location.href = await tenantService.getGoogleConnectUrl();
                }}
              >
                <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                Conectar Google Calendar
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={loadCalendars}
                  disabled={loadingCalendars}
                >
                  {loadingCalendars ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  {calendars.length ? "Atualizar" : "Ver calendários"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive"
                  onClick={handleDisconnect}
                  disabled={saving}
                >
                  <Unlink className="mr-1.5 h-3.5 w-3.5" />
                  Desconectar
                </Button>
              </>
            )}
          </div>

          <CalendarPickerInline
            calendars={calendars}
            selectedId={status?.google.calendarId ?? null}
            onSelect={handleSelectCalendar}
          />
        </div>
      </CardContent>
    </Card>
  );
}

function ProfessionalCalendarCard() {
  const [professionals, setProfessionals] = useState<Professional[]>([]);
  const [statuses, setStatuses] = useState<Record<string, ProfessionalCalendarStatus>>({});
  const [calendarsMap, setCalendarsMap] = useState<
    Record<string, { id: string; name: string; primary: boolean }[]>
  >({});
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});

  useEffect(() => {
    professionalsService
      .list()
      .then(async (profs) => {
        setProfessionals(profs);
        const results = await Promise.all(
          profs.map((p) => professionalsService.getCalendarStatus(p.id).catch(() => null)),
        );
        const map: typeof statuses = {};
        profs.forEach((p, i) => {
          if (results[i]) map[p.id] = results[i]!;
        });
        setStatuses(map);
      })
      .catch(() => {});
  }, []);

  async function loadCalendars(profId: string) {
    setLoadingMap((m) => ({ ...m, [profId]: true }));
    try {
      const list = await professionalsService.listCalendars(profId);
      setCalendarsMap((m) => ({ ...m, [profId]: list }));
    } catch {
      setCalendarsMap((m) => ({ ...m, [profId]: [] }));
    }
    setLoadingMap((m) => ({ ...m, [profId]: false }));
  }

  async function handleSelectCalendar(profId: string, cal: { id: string; name: string }) {
    await professionalsService.selectCalendar(profId, cal.id, cal.name);
    const s = await professionalsService.getCalendarStatus(profId).catch(() => null);
    if (s) setStatuses((m) => ({ ...m, [profId]: s }));
  }

  async function handleDisconnect(profId: string) {
    await professionalsService.disconnectCalendar(profId);
    setStatuses((m) => ({
      ...m,
      [profId]: {
        connected: false,
        calendarId: null,
        calendarName: null,
        connectedEmail: null,
        connectedAt: null,
      },
    }));
    setCalendarsMap((m) => ({ ...m, [profId]: [] }));
  }

  if (!professionals.length) return null;

  return (
    <Card className="rounded-xl border-border/60 shadow-sm">
      <CardContent className="p-6 space-y-5">
        <div>
          <p className="text-sm font-semibold">Agenda por profissional</p>
          <p className="text-xs text-muted-foreground">
            Cada médico pode usar sua própria conta Google Calendar
          </p>
        </div>

        <div className="space-y-3">
          {professionals.map((prof) => {
            const st = statuses[prof.id];
            const isConn = st?.connected ?? false;
            const cals = calendarsMap[prof.id] ?? [];
            const isLoading = loadingMap[prof.id] ?? false;
            const meta = prof.metadata as { specialty?: string } | undefined;

            return (
              <div key={prof.id} className="rounded-lg border border-border/60 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium">{prof.name}</p>
                    {meta?.specialty && (
                      <p className="text-xs text-muted-foreground">{meta.specialty}</p>
                    )}
                  </div>
                  {isConn ? (
                    <Badge variant="secondary" className="text-emerald-600 bg-emerald-50 text-xs">
                      Conectado
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="text-muted-foreground text-xs">
                      Sem agenda própria
                    </Badge>
                  )}
                </div>

                {isConn && (
                  <div className="space-y-1 text-xs text-muted-foreground">
                    <p>
                      {st.connectedEmail && (
                        <>
                          Conta: <strong>{st.connectedEmail}</strong> ·{" "}
                        </>
                      )}
                      {st.calendarName ? (
                        <>
                          Calendário: <strong>{st.calendarName}</strong>
                        </>
                      ) : (
                        "Nenhum calendário selecionado"
                      )}
                    </p>
                    <p className={st.syncHealthy ? "text-emerald-600" : "text-amber-600"}>
                      {st.syncHealthy
                        ? "Google é a fonte ativa"
                        : "Sincronização ainda não saudável"}
                      {st.lastSyncedAt
                        ? ` · última leitura ${new Date(st.lastSyncedAt).toLocaleString("pt-BR")}`
                        : " · primeira leitura pendente"}
                    </p>
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  {!isConn ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={async () => {
                        window.location.href = await professionalsService.getCalendarConnectUrl(
                          prof.id,
                        );
                      }}
                    >
                      <GoogleIcon />
                      <span className="ml-1.5">Conectar Google Calendar</span>
                    </Button>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => loadCalendars(prof.id)}
                        disabled={isLoading}
                      >
                        {isLoading ? (
                          <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                        )}
                        {cals.length ? "Atualizar" : "Ver calendários"}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive"
                        onClick={() => handleDisconnect(prof.id)}
                      >
                        <Unlink className="mr-1.5 h-3.5 w-3.5" />
                        Desconectar
                      </Button>
                    </>
                  )}
                </div>

                <CalendarPickerInline
                  calendars={cals}
                  selectedId={st?.calendarId ?? null}
                  onSelect={(cal) => handleSelectCalendar(prof.id, cal)}
                />
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}

const DAYS_PT: { key: string; label: string }[] = [
  { key: "1", label: "Segunda" },
  { key: "2", label: "Terça" },
  { key: "3", label: "Quarta" },
  { key: "4", label: "Quinta" },
  { key: "5", label: "Sexta" },
  { key: "6", label: "Sábado" },
  { key: "0", label: "Domingo" },
];

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function validateHours(wh: WorkingHours): string | null {
  for (const day of Object.keys(wh)) {
    for (const iv of wh[day] ?? []) {
      if (!HHMM_RE.test(iv.start) || !HHMM_RE.test(iv.end))
        return `Horário inválido em ${day}: use HH:MM`;
      if (iv.start >= iv.end) return `O início precisa ser antes do fim (${iv.start}–${iv.end})`;
    }
  }
  return null;
}

function ProfessionalScheduleCard() {
  const [professionals, setProfessionals] = useState<Professional[]>([]);
  const [drafts, setDrafts] = useState<Record<string, { wh: WorkingHours; slot: number }>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<Record<string, Date>>({});
  const [errorMap, setErrorMap] = useState<Record<string, string | null>>({});

  useEffect(() => {
    professionalsService
      .list()
      .then((profs) => {
        setProfessionals(profs);
        const map: typeof drafts = {};
        profs.forEach((p) => {
          map[p.id] = { wh: p.workingHours, slot: p.slotDurationMins };
        });
        setDrafts(map);
      })
      .catch(() => {});
  }, []);

  function updateDraft(profId: string, patch: Partial<{ wh: WorkingHours; slot: number }>) {
    setDrafts((d) => ({ ...d, [profId]: { ...d[profId], ...patch } }));
  }

  function setInterval(
    profId: string,
    day: string,
    idx: number,
    field: keyof WorkingInterval,
    value: string,
  ) {
    const draft = drafts[profId];
    if (!draft) return;
    const dayList = [...(draft.wh[day] ?? [])];
    dayList[idx] = { ...dayList[idx], [field]: value };
    updateDraft(profId, { wh: { ...draft.wh, [day]: dayList } });
  }

  function addInterval(profId: string, day: string) {
    const draft = drafts[profId];
    if (!draft) return;
    const dayList = [...(draft.wh[day] ?? []), { start: "08:00", end: "12:00" }];
    updateDraft(profId, { wh: { ...draft.wh, [day]: dayList } });
  }

  function removeInterval(profId: string, day: string, idx: number) {
    const draft = drafts[profId];
    if (!draft) return;
    const dayList = (draft.wh[day] ?? []).filter((_, i) => i !== idx);
    updateDraft(profId, { wh: { ...draft.wh, [day]: dayList } });
  }

  async function save(profId: string) {
    const draft = drafts[profId];
    if (!draft) return;
    const err = validateHours(draft.wh);
    if (err) {
      setErrorMap((m) => ({ ...m, [profId]: err }));
      return;
    }
    if (!Number.isInteger(draft.slot) || draft.slot < 5 || draft.slot > 240) {
      setErrorMap((m) => ({
        ...m,
        [profId]: "Duração da consulta deve ser inteiro entre 5 e 240 minutos.",
      }));
      return;
    }
    setSavingId(profId);
    setErrorMap((m) => ({ ...m, [profId]: null }));
    try {
      const updated = await professionalsService.update(profId, {
        workingHours: draft.wh,
        slotDurationMins: draft.slot,
      });
      setProfessionals((ps) => ps.map((p) => (p.id === profId ? updated : p)));
      setSavedAt((m) => ({ ...m, [profId]: new Date() }));
    } catch (e) {
      setErrorMap((m) => ({ ...m, [profId]: e instanceof Error ? e.message : "Erro ao salvar" }));
    } finally {
      setSavingId(null);
    }
  }

  if (!professionals.length) return null;

  return (
    <Card className="rounded-xl border-border/60 shadow-sm">
      <CardContent className="p-6 space-y-5">
        <div>
          <p className="text-sm font-semibold">Dias e horários de atendimento por profissional</p>
          <p className="text-xs text-muted-foreground">
            Os horários abaixo definem quando o agente pode marcar consultas. A duração configurada
            é o tamanho de cada slot na agenda.
          </p>
        </div>

        <div className="space-y-4">
          {professionals.map((prof) => {
            const draft = drafts[prof.id];
            if (!draft) return null;
            const err = errorMap[prof.id];
            const lastSaved = savedAt[prof.id];
            return (
              <div key={prof.id} className="rounded-lg border border-border/60 p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium">{prof.name}</p>
                    {prof.specialty && (
                      <p className="text-xs text-muted-foreground">{prof.specialty}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <Label htmlFor={`slot-${prof.id}`} className="text-xs">
                      Duração (min)
                    </Label>
                    <Input
                      id={`slot-${prof.id}`}
                      type="number"
                      min={5}
                      max={240}
                      step={5}
                      value={draft.slot}
                      onChange={(e) =>
                        updateDraft(prof.id, { slot: parseInt(e.target.value || "0", 10) })
                      }
                      className="w-20 h-8"
                    />
                  </div>
                </div>

                <div className="grid gap-2">
                  {DAYS_PT.map(({ key, label }) => {
                    const intervals = draft.wh[key] ?? [];
                    return (
                      <div key={key} className="grid grid-cols-[100px_1fr_auto] items-start gap-3">
                        <p className="text-xs font-medium mt-2">{label}</p>
                        <div className="space-y-1.5">
                          {intervals.length === 0 ? (
                            <p className="text-xs text-muted-foreground italic mt-2">Fechado</p>
                          ) : (
                            intervals.map((iv, idx) => (
                              <div key={idx} className="flex items-center gap-2">
                                <Input
                                  type="time"
                                  value={iv.start}
                                  onChange={(e) =>
                                    setInterval(prof.id, key, idx, "start", e.target.value)
                                  }
                                  className="w-28 h-8"
                                />
                                <span className="text-xs text-muted-foreground">até</span>
                                <Input
                                  type="time"
                                  value={iv.end}
                                  onChange={(e) =>
                                    setInterval(prof.id, key, idx, "end", e.target.value)
                                  }
                                  className="w-28 h-8"
                                />
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 w-7 p-0 text-destructive"
                                  onClick={() => removeInterval(prof.id, key, idx)}
                                  aria-label="Remover intervalo"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              </div>
                            ))
                          )}
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-8"
                          onClick={() => addInterval(prof.id, key)}
                        >
                          <Plus className="mr-1 h-3.5 w-3.5" />
                          Intervalo
                        </Button>
                      </div>
                    );
                  })}
                </div>

                {err && <p className="text-xs text-destructive">{err}</p>}

                <div className="flex items-center justify-between border-t border-border/40 pt-3">
                  <span className="text-xs text-muted-foreground">
                    {lastSaved
                      ? `Salvo às ${lastSaved.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`
                      : "Alterações não salvas"}
                  </span>
                  <Button size="sm" onClick={() => save(prof.id)} disabled={savingId === prof.id}>
                    {savingId === prof.id ? (
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Save className="mr-1.5 h-3.5 w-3.5" />
                    )}
                    Salvar
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}

function ChannelToggle({
  label,
  value,
  onChange,
}: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5">
      <span className="text-sm">{label}</span>
      <Switch checked={value} onCheckedChange={onChange} />
    </div>
  );
}
