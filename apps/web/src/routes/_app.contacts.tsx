import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { Plus, Search, Users } from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { EmptyState } from "@/components/shared/EmptyState";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAsync } from "@/hooks/useAsync";
import { contactService } from "@/services/contactService";

export const Route = createFileRoute("/_app/contacts")({
  head: () => ({ meta: [{ title: "Contatos — AI Vertical Platform" }] }),
  component: ContactsPage,
});

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "short" });
}

function ContactsPage() {
  const navigate = useNavigate();
  const { data, loading, error, refetch } = useAsync(() => contactService.list());
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: "", email: "", phone: "", documentNumber: "" });

  const filtered = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    if (!q) return data;
    return data.filter(
      (c) => c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q) || c.documentNumber.includes(q),
    );
  }, [data, query]);

  const handleCreate = async () => {
    await contactService.create({ ...form, tags: ["novo"] });
    setOpen(false);
    setForm({ name: "", email: "", phone: "", documentNumber: "" });
    refetch();
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Contatos"
        description="Pacientes, clientes ou leads — depende do vertical do tenant."
        actions={
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button size="sm">
                <Plus className="mr-2 h-4 w-4" />
                Novo contato
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Novo contato</DialogTitle>
                <DialogDescription>Adicione um contato à base do tenant.</DialogDescription>
              </DialogHeader>
              <div className="grid gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="name">Nome</Label>
                  <Input id="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="email">E-mail</Label>
                  <Input id="email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="phone">Telefone</Label>
                    <Input id="phone" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="doc">Documento</Label>
                    <Input id="doc" value={form.documentNumber} onChange={(e) => setForm({ ...form, documentNumber: e.target.value })} />
                  </div>
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
                <Button onClick={handleCreate} disabled={!form.name}>Adicionar</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        }
      />

      <div className="flex items-center gap-2">
        <div className="relative max-w-sm flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar por nome, e-mail ou documento" className="pl-9" />
        </div>
      </div>

      {loading && <LoadingState variant="skeleton-rows" rows={6} />}
      {error && <ErrorState onRetry={refetch} />}
      {data && filtered.length === 0 && (
        <EmptyState
          icon={Users}
          title={query ? "Nenhum contato encontrado" : "Nenhum contato cadastrado"}
          description={query ? "Ajuste a busca ou cadastre um novo contato." : "Adicione seu primeiro contato para começar."}
          actionLabel="Novo contato"
          onAction={() => setOpen(true)}
        />
      )}
      {data && filtered.length > 0 && (
        <Card className="overflow-hidden rounded-xl border-border/60 shadow-sm">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Nome</TableHead>
                <TableHead>Contato</TableHead>
                <TableHead>Documento</TableHead>
                <TableHead>Tags</TableHead>
                <TableHead className="text-right">Última interação</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((c) => (
                <TableRow key={c.id} className="cursor-pointer" onClick={() => navigate({ to: "/contacts/$id", params: { id: c.id } })}>
                  <TableCell className="font-medium">{c.name}</TableCell>
                  <TableCell>
                    <div className="text-sm">{c.email}</div>
                    <div className="text-xs text-muted-foreground">{c.phone}</div>
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">{c.documentNumber}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {c.tags.map((t) => (
                        <StatusBadge key={t} label={t} tone={t === "vip" ? "warning" : "neutral"} />
                      ))}
                    </div>
                  </TableCell>
                  <TableCell className="text-right text-sm text-muted-foreground">{formatDate(c.lastInteractionAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
