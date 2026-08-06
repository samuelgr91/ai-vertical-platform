import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  Calendar,
  Plus,
  Clock,
  User,
  CheckCircle2,
  XCircle,
  Loader2,
  ExternalLink,
  RefreshCw,
} from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { EmptyState } from "@/components/shared/EmptyState";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useAsync } from "@/hooks/useAsync";
import { eventService, type CalendarEvent } from "@/services/eventService";
import { professionalsService } from "@/services/professionalsService";

export const Route = createFileRoute("/_app/events")({
  head: () => ({ meta: [{ title: "Agenda — AI Vertical Platform" }] }),
  component: EventsPage,
});

const statusTone = {
  scheduled: "info",
  reserved: "warning",
  done: "success",
  cancelled: "neutral",
  no_show: "danger",
} as const;
const statusLabel = {
  scheduled: "Agendado",
  reserved: "Pré-reserva",
  done: "Concluído",
  cancelled: "Cancelado",
  no_show: "Não compareceu",
} as const;
const syncLabel: Record<string, string> = {
  NOT_REQUIRED: "Calendar não utilizado",
  PENDING: "Sincronização pendente",
  RETRY_PENDING: "Nova tentativa Calendar",
  SYNCED: "Calendar sincronizado",
  CONFLICT: "Conflito no Calendar",
  FAILED: "Falha no Calendar",
};
const syncTone = {
  NOT_REQUIRED: "neutral",
  PENDING: "warning",
  RETRY_PENDING: "warning",
  SYNCED: "success",
  CONFLICT: "danger",
  FAILED: "danger",
} as const;
const typeLabels: Record<string, string> = {
  consulta: "Consulta",
  retorno: "Retorno",
  exame: "Exame",
  cirurgia: "Cirurgia",
  reunião: "Reunião",
  google_busy: "Bloqueio Google",
};

function formatTime(iso: string) {
  return new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

function formatDay(iso: string) {
  return new Date(iso).toLocaleDateString("pt-BR", {
    weekday: "long",
    day: "2-digit",
    month: "long",
  });
}

function groupByDay(events: CalendarEvent[]) {
  const map = new Map<string, CalendarEvent[]>();
  for (const ev of events) {
    const day = ev.startsAt.slice(0, 10);
    if (!map.has(day)) map.set(day, []);
    map.get(day)!.push(ev);
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function EventsPage() {
  const { data, loading, error, refetch } = useAsync(() =>
    eventService.list(undefined, undefined, true),
  );
  const { data: professionals } = useAsync(() => professionalsService.list());
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [reconciledData, setReconciledData] = useState<CalendarEvent[] | null>(null);
  const [showCancelled, setShowCancelled] = useState(false);
  const [form, setForm] = useState({
    title: "",
    type: "consulta",
    startsAt: "",
    endsAt: "",
    notes: "",
    professionalId: "",
  });

  const handleCreate = async () => {
    if (!form.title || !form.startsAt) return;
    setSaving(true);
    try {
      await eventService.create({
        title: form.title,
        type: form.type,
        startsAt: new Date(form.startsAt).toISOString(),
        endsAt: form.endsAt ? new Date(form.endsAt).toISOString() : undefined,
        notes: form.notes || undefined,
        professionalId: form.professionalId || undefined,
      });
      setOpen(false);
      setReconciledData(null);
      setForm({
        title: "",
        type: "consulta",
        startsAt: "",
        endsAt: "",
        notes: "",
        professionalId: "",
      });
      refetch();
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (id: string, status: CalendarEvent["status"]) => {
    await eventService.updateStatus(id, status);
    setReconciledData(null);
    refetch();
  };

  const handleReconcile = async () => {
    setReconciling(true);
    try {
      setReconciledData(await eventService.list(undefined, undefined, true));
    } finally {
      setReconciling(false);
    }
  };

  const visibleData = reconciledData ?? data;
  const groups = visibleData
    ? groupByDay(visibleData.filter((event) => showCancelled || event.status !== "cancelled"))
    : [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Agenda"
        description="Google é a fonte de verdade das agendas conectadas; consultas e bloqueios pessoais são atualizados antes da exibição."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => setShowCancelled((value) => !value)}>
              {showCancelled ? "Ocultar cancelados" : "Mostrar cancelados"}
            </Button>
            <Button variant="outline" size="sm" onClick={handleReconcile} disabled={reconciling}>
              <RefreshCw className={`mr-2 h-4 w-4 ${reconciling ? "animate-spin" : ""}`} />
              Atualizar do Google
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
              <DialogTrigger asChild>
                <Button size="sm">
                  <Plus className="mr-2 h-4 w-4" />
                  Novo evento
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Novo evento</DialogTitle>
                  <DialogDescription>Agende um compromisso na agenda do tenant.</DialogDescription>
                </DialogHeader>
                <div className="grid gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="ev-title">Título</Label>
                    <Input
                      id="ev-title"
                      value={form.title}
                      onChange={(e) => setForm({ ...form, title: e.target.value })}
                      placeholder="Ex: Consulta inicial — Marcos"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>Tipo</Label>
                    <Select value={form.type} onValueChange={(v) => setForm({ ...form, type: v })}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.entries(typeLabels).map(([val, label]) => (
                          <SelectItem key={val} value={val}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label>Profissional / agenda</Label>
                    <Select
                      value={form.professionalId || "unassigned"}
                      onValueChange={(value) =>
                        setForm({
                          ...form,
                          professionalId: value === "unassigned" ? "" : value,
                        })
                      }
                    >
                      <SelectTrigger>
                        <SelectValue placeholder="Selecione o profissional" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="unassigned">Agenda geral do tenant</SelectItem>
                        {(professionals ?? []).map((professional) => (
                          <SelectItem key={professional.id} value={professional.id}>
                            {professional.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      Se o profissional usa Google Calendar, a confirmação só termina após a
                      gravação nessa agenda.
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="ev-start">Início</Label>
                      <Input
                        id="ev-start"
                        type="datetime-local"
                        value={form.startsAt}
                        onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ev-end">Término (opcional)</Label>
                      <Input
                        id="ev-end"
                        type="datetime-local"
                        value={form.endsAt}
                        onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ev-notes">Observações</Label>
                    <Input
                      id="ev-notes"
                      value={form.notes}
                      onChange={(e) => setForm({ ...form, notes: e.target.value })}
                      placeholder="Opcional"
                    />
                  </div>
                </div>
                <DialogFooter>
                  <Button variant="outline" onClick={() => setOpen(false)}>
                    Cancelar
                  </Button>
                  <Button onClick={handleCreate} disabled={!form.title || !form.startsAt || saving}>
                    {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    Agendar
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </div>
        }
      />

      {loading && <LoadingState variant="skeleton-cards" rows={3} />}
      {error && <ErrorState onRetry={refetch} />}
      {data && groups.length === 0 && (
        <EmptyState
          icon={Calendar}
          title="Nenhum evento agendado"
          description="Crie o primeiro evento para aparecer aqui."
          actionLabel="Novo evento"
          onAction={() => setOpen(true)}
        />
      )}

      {groups.map(([day, events]) => (
        <div key={day} className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {formatDay(events[0].startsAt)}
          </p>
          <div className="space-y-2">
            {events.map((ev) => (
              <EventRow key={ev.id} ev={ev} onStatusChange={handleStatusChange} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function EventRow({
  ev,
  onStatusChange,
}: {
  ev: CalendarEvent;
  onStatusChange: (id: string, status: CalendarEvent["status"]) => void;
}) {
  return (
    <div className="flex items-start gap-4 rounded-xl border border-border/60 bg-card/40 px-4 py-3 transition hover:border-border hover:bg-card/70">
      <div className="flex w-16 shrink-0 flex-col items-center pt-0.5 text-center">
        <Clock className="mb-1 h-3.5 w-3.5 text-muted-foreground" />
        <span className="text-xs font-semibold">{formatTime(ev.startsAt)}</span>
        {ev.endsAt && (
          <span className="text-[10px] text-muted-foreground">{formatTime(ev.endsAt)}</span>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium leading-tight">{ev.title}</span>
          <StatusBadge label={typeLabels[ev.type] ?? ev.type} tone="neutral" />
          {ev.source === "google_external" && (
            <StatusBadge
              label={ev.blocking ? "Bloqueia horários" : "Não bloqueia horários"}
              tone={ev.blocking ? "warning" : "neutral"}
            />
          )}
          <StatusBadge label={statusLabel[ev.status]} tone={statusTone[ev.status]} />
          {ev.calendarSyncStatus && (
            <StatusBadge
              label={syncLabel[ev.calendarSyncStatus] ?? ev.calendarSyncStatus}
              tone={syncTone[ev.calendarSyncStatus]}
            />
          )}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          {ev.contactName && (
            <span className="flex items-center gap-1">
              <User className="h-3 w-3" />
              {ev.contactName}
            </span>
          )}
          {ev.professionalName && <span>{ev.professionalName}</span>}
          {ev.notes && <span className="italic">"{ev.notes}"</span>}
          {ev.source === "google_external" && <span>Evento externo somente leitura</span>}
          {ev.cancellationSource === "google_manual" && (
            <span className="text-amber-700 dark:text-amber-300">
              Cancelado manualmente no Google · motivo não informado
            </span>
          )}
          {ev.calendarNotices?.some((notice) => notice.type === "MANUAL_RESCHEDULE") && (
            <span className="text-sky-700 dark:text-sky-300">
              Horário movido manualmente no Google e refletido no sistema
            </span>
          )}
          {ev.calendarSyncVersion !== undefined && (
            <span>
              versão {ev.version ?? 1} · Calendar {ev.calendarSyncedVersion ?? 0}/
              {ev.calendarSyncVersion}
            </span>
          )}
          {ev.googleLink && (
            <a
              href={ev.googleLink}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1 text-sky-700 hover:underline dark:text-sky-300"
            >
              <ExternalLink className="h-3 w-3" />
              Abrir no Google
            </a>
          )}
        </div>
      </div>

      {ev.status === "scheduled" && !ev.readOnly && (
        <div className="flex shrink-0 gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-green-600 hover:text-green-700"
            title="Marcar como concluído"
            onClick={() => onStatusChange(ev.id, "done")}
          >
            <CheckCircle2 className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground hover:text-destructive"
            title="Cancelar evento"
            onClick={() => onStatusChange(ev.id, "cancelled")}
          >
            <XCircle className="h-4 w-4" />
          </Button>
        </div>
      )}
    </div>
  );
}
