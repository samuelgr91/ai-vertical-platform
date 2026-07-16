import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, Briefcase, Calendar, FileText, Mail, MessageSquare, Phone, User } from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useAsync } from "@/hooks/useAsync";
import { contactService } from "@/services/contactService";

export const Route = createFileRoute("/_app/contacts/$id")({
  head: () => ({ meta: [{ title: "Perfil do Contato — AI Vertical Platform" }] }),
  component: ContactProfilePage,
});

const casePriorityTone = { high: "danger", medium: "warning", low: "neutral" } as const;
const caseStatusTone: Record<string, "info" | "warning" | "neutral" | "success"> = {
  open: "info", in_progress: "warning", waiting: "neutral", closed: "success",
};
const caseStatusLabel: Record<string, string> = {
  open: "Aberto", in_progress: "Em andamento", waiting: "Aguardando", closed: "Concluído",
};
const docStatusTone: Record<string, "info" | "warning" | "neutral" | "success"> = {
  processed: "success", processing: "info", pending: "neutral", failed: "danger" as never,
};

function fmt(iso: string) {
  return new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "short", year: "numeric" });
}
function fmtDateTime(iso: string) {
  return new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

function ContactProfilePage() {
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const { data, loading, error, refetch } = useAsync(() => contactService.getProfile(id), [id]);

  if (loading) return <div className="space-y-6"><LoadingState variant="skeleton-cards" rows={3} /></div>;
  if (error) return <ErrorState onRetry={refetch} />;
  if (!data) return null;

  const { contact, cases, events, conversations, documents } = data;
  const initials = contact.name.split(" ").map((n) => n[0]).slice(0, 2).join("").toUpperCase();

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => navigate({ to: "/contacts" })} className="-ml-2">
          <ArrowLeft className="mr-1 h-4 w-4" />
          Contatos
        </Button>
      </div>

      {/* Header card */}
      <Card className="rounded-xl border-border/60 shadow-sm">
        <CardContent className="flex flex-col gap-4 p-6 sm:flex-row sm:items-start">
          <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-muted text-xl font-bold">
            {initials}
          </div>
          <div className="flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold">{contact.name}</h1>
              {contact.tags.map((t) => (
                <Badge key={t} variant="outline" className="text-[10px]">{t}</Badge>
              ))}
            </div>
            <div className="flex flex-wrap gap-4 text-sm text-muted-foreground">
              {contact.email && <span className="flex items-center gap-1"><Mail className="h-3.5 w-3.5" />{contact.email}</span>}
              {contact.phone && <span className="flex items-center gap-1"><Phone className="h-3.5 w-3.5" />{contact.phone}</span>}
              {contact.documentNumber && <span className="flex items-center gap-1"><User className="h-3.5 w-3.5" />{contact.documentNumber}</span>}
            </div>
            <p className="text-xs text-muted-foreground">
              Cadastrado em {fmt(contact.createdAt)}
              {contact.lastInteractionAt && <> · Última interação {fmt(contact.lastInteractionAt)}</>}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Related data grid */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Cases */}
        <Card className="rounded-xl border-border/60 shadow-sm">
          <CardHeader className="flex flex-row items-center gap-2 pb-2">
            <Briefcase className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-sm font-medium">Casos ({cases.length})</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 pt-0">
            {cases.length === 0 && <p className="py-4 text-center text-xs text-muted-foreground">Nenhum caso</p>}
            {cases.map((c) => (
              <div key={c.id} className="flex items-center justify-between rounded-lg border border-border/50 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium">{c.title}</p>
                  <p className="text-[10px] text-muted-foreground">{fmtDateTime(c.updatedAt)}</p>
                </div>
                <div className="ml-2 flex shrink-0 gap-1">
                  <StatusBadge label={caseStatusLabel[c.status] ?? c.status} tone={caseStatusTone[c.status] ?? "neutral"} />
                  <StatusBadge label={c.priority} tone={casePriorityTone[c.priority as keyof typeof casePriorityTone] ?? "neutral"} />
                </div>
              </div>
            ))}
          </CardContent>
        </Card>

        {/* Events */}
        <Card className="rounded-xl border-border/60 shadow-sm">
          <CardHeader className="flex flex-row items-center gap-2 pb-2">
            <Calendar className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-sm font-medium">Eventos ({events.length})</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 pt-0">
            {events.length === 0 && <p className="py-4 text-center text-xs text-muted-foreground">Nenhum evento</p>}
            {events.map((e) => (
              <div key={e.id} className="flex items-center justify-between rounded-lg border border-border/50 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium">{e.title}</p>
                  <p className="text-[10px] text-muted-foreground">{fmtDateTime(e.startsAt)}</p>
                </div>
                <StatusBadge label={e.type} tone="neutral" />
              </div>
            ))}
          </CardContent>
        </Card>

        {/* Conversations */}
        <Card className="rounded-xl border-border/60 shadow-sm">
          <CardHeader className="flex flex-row items-center gap-2 pb-2">
            <MessageSquare className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-sm font-medium">Conversas ({conversations.length})</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 pt-0">
            {conversations.length === 0 && <p className="py-4 text-center text-xs text-muted-foreground">Nenhuma conversa</p>}
            {conversations.map((cv) => (
              <div key={cv.id} className="flex items-center justify-between rounded-lg border border-border/50 px-3 py-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium capitalize">{cv.channel}</p>
                  <p className="text-[10px] text-muted-foreground">{cv.messageCount} mensagens · {fmtDateTime(cv.updatedAt)}</p>
                </div>
                <StatusBadge label={cv.status === "open" ? "Aberta" : "Fechada"} tone={cv.status === "open" ? "info" : "neutral"} />
              </div>
            ))}
          </CardContent>
        </Card>

        {/* Documents */}
        <Card className="rounded-xl border-border/60 shadow-sm">
          <CardHeader className="flex flex-row items-center gap-2 pb-2">
            <FileText className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-sm font-medium">Documentos ({documents.length})</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 pt-0">
            {documents.length === 0 && <p className="py-4 text-center text-xs text-muted-foreground">Nenhum documento</p>}
            {documents.map((d) => (
              <div key={d.id} className="flex items-center justify-between rounded-lg border border-border/50 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium">{d.title}</p>
                  <p className="text-[10px] text-muted-foreground">{d.documentType} · {fmt(d.createdAt)}</p>
                </div>
                <StatusBadge label={d.status} tone={docStatusTone[d.status] ?? "neutral"} />
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
