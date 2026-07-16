import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Copy, Loader2, Plus, Shield, Users } from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { EmptyState } from "@/components/shared/EmptyState";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useAsync } from "@/hooks/useAsync";
import { teamService, type TeamMember, type UserRole } from "@/services/teamService";

export const Route = createFileRoute("/_app/settings/team")({
  head: () => ({ meta: [{ title: "Equipe — AI Vertical Platform" }] }),
  component: TeamPage,
});

const roleTone = { admin: "warning", operator: "neutral" } as const;
const roleLabel = { admin: "Admin", operator: "Operador" };
const statusTone = { active: "success", inactive: "neutral", invited: "info" } as const;
const statusLabel = { active: "Ativo", inactive: "Inativo", invited: "Convidado" };

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "short", year: "numeric" });
}

function TeamPage() {
  const { data, loading, error, refetch } = useAsync(() => teamService.list());
  const [inviteOpen, setInviteOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ name: "", email: "", role: "operator" as UserRole });
  const [inviteResult, setInviteResult] = useState<{ name: string; email: string; tempPassword: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const handleInvite = async () => {
    if (!form.name || !form.email) return;
    setSaving(true);
    try {
      const res = await teamService.invite(form.name, form.email, form.role);
      setInviteResult({ name: res.user.name, email: res.user.email, tempPassword: res.tempPassword });
      setForm({ name: "", email: "", role: "operator" });
      refetch();
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleDeactivate = async (m: TeamMember) => {
    await teamService.updateStatus(m.id, m.status === "inactive" ? "ACTIVE" : "INACTIVE");
    refetch();
  };

  const handleRoleChange = async (m: TeamMember, role: UserRole) => {
    await teamService.updateRole(m.id, role);
    refetch();
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Equipe"
        description="Gerencie os membros e permissões do seu tenant."
        actions={
          <Dialog open={inviteOpen} onOpenChange={(o) => { setInviteOpen(o); if (!o) setInviteResult(null); }}>
            <DialogTrigger asChild>
              <Button size="sm">
                <Plus className="mr-2 h-4 w-4" />
                Convidar membro
              </Button>
            </DialogTrigger>
            <DialogContent>
              {!inviteResult ? (
                <>
                  <DialogHeader>
                    <DialogTitle>Convidar membro</DialogTitle>
                    <DialogDescription>O acesso temporário será gerado após o convite.</DialogDescription>
                  </DialogHeader>
                  <div className="grid gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="inv-name">Nome</Label>
                      <Input id="inv-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Nome completo" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="inv-email">E-mail</Label>
                      <Input id="inv-email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="email@exemplo.com" />
                    </div>
                    <div className="space-y-1.5">
                      <Label>Papel</Label>
                      <Select value={form.role} onValueChange={(v) => setForm({ ...form, role: v as UserRole })}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="admin">Admin — acesso total</SelectItem>
                          <SelectItem value="operator">Operador — acesso operacional</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <DialogFooter>
                    <Button variant="outline" onClick={() => setInviteOpen(false)}>Cancelar</Button>
                    <Button onClick={handleInvite} disabled={!form.name || !form.email || saving}>
                      {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      Gerar acesso
                    </Button>
                  </DialogFooter>
                </>
              ) : (
                <>
                  <DialogHeader>
                    <DialogTitle>Acesso gerado</DialogTitle>
                    <DialogDescription>Compartilhe estas credenciais com <strong>{inviteResult.name}</strong>. A senha só é exibida uma vez.</DialogDescription>
                  </DialogHeader>
                  <div className="space-y-3 rounded-lg border border-border/60 bg-muted/40 p-4">
                    <div className="space-y-0.5">
                      <p className="text-xs text-muted-foreground">E-mail</p>
                      <p className="text-sm font-medium">{inviteResult.email}</p>
                    </div>
                    <div className="space-y-0.5">
                      <p className="text-xs text-muted-foreground">Senha temporária</p>
                      <div className="flex items-center gap-2">
                        <code className="flex-1 rounded bg-background px-2 py-1 text-sm font-mono">{inviteResult.tempPassword}</code>
                        <Button variant="outline" size="icon" className="h-7 w-7" onClick={() => handleCopy(`Email: ${inviteResult.email}\nSenha: ${inviteResult.tempPassword}`)}>
                          <Copy className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                    {copied && <p className="text-xs text-green-600">Copiado!</p>}
                  </div>
                  <DialogFooter>
                    <Button onClick={() => { setInviteOpen(false); setInviteResult(null); }}>Fechar</Button>
                  </DialogFooter>
                </>
              )}
            </DialogContent>
          </Dialog>
        }
      />

      {loading && <LoadingState variant="skeleton-rows" rows={4} />}
      {error && <ErrorState onRetry={refetch} />}
      {data && data.length === 0 && <EmptyState icon={Users} title="Nenhum membro" description="Convide o primeiro membro da equipe." actionLabel="Convidar" onAction={() => setInviteOpen(true)} />}
      {data && data.length > 0 && (
        <Card className="overflow-hidden rounded-xl border-border/60 shadow-sm">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Membro</TableHead>
                <TableHead>Papel</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Desde</TableHead>
                <TableHead className="w-12" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.map((m) => (
                <TableRow key={m.id}>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold uppercase">
                        {m.name.split(" ").map((n) => n[0]).slice(0, 2).join("")}
                      </div>
                      <div>
                        <p className="text-sm font-medium">{m.name}</p>
                        <p className="text-xs text-muted-foreground">{m.email}</p>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <StatusBadge label={roleLabel[m.role]} tone={roleTone[m.role]} />
                  </TableCell>
                  <TableCell>
                    <StatusBadge label={statusLabel[m.status]} tone={statusTone[m.status]} />
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">{formatDate(m.createdAt)}</TableCell>
                  <TableCell>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" className="h-7 w-7">
                          <Shield className="h-3.5 w-3.5" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => handleRoleChange(m, m.role === "admin" ? "operator" : "admin")}>
                          Tornar {m.role === "admin" ? "Operador" : "Admin"}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => handleDeactivate(m)}>
                          {m.status === "inactive" ? "Reativar" : "Desativar"}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
