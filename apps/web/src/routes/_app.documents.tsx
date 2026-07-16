import { createFileRoute, Link } from "@tanstack/react-router";
import { FileText, Upload } from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { LoadingState } from "@/components/shared/LoadingState";
import { ErrorState } from "@/components/shared/ErrorState";
import { EmptyState } from "@/components/shared/EmptyState";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAsync } from "@/hooks/useAsync";
import { documentService, type DocumentStatus } from "@/services/documentService";

export const Route = createFileRoute("/_app/documents")({
  head: () => ({ meta: [{ title: "Documentos — AI Vertical Platform" }] }),
  component: DocumentsPage,
});

const tone: Record<DocumentStatus, "info" | "success" | "danger"> = {
  processing: "info",
  indexed: "success",
  failed: "danger",
};
const label: Record<DocumentStatus, string> = {
  processing: "Processando",
  indexed: "Indexado",
  failed: "Falhou",
};

function DocumentsPage() {
  const { data, loading, error, refetch } = useAsync(() => documentService.list());

  return (
    <div className="space-y-6">
      <PageHeader
        title="Documentos"
        description="Documentos enviados ao tenant. O motor RAG indexa em chunks para responder com fontes."
        actions={
          <Button asChild size="sm">
            <Link to="/documents/upload">
              <Upload className="mr-2 h-4 w-4" />
              Enviar documento
            </Link>
          </Button>
        }
      />

      {loading && <LoadingState variant="skeleton-rows" rows={5} />}
      {error && <ErrorState onRetry={refetch} />}
      {data && data.length === 0 && (
        <EmptyState
          icon={FileText}
          title="Nenhum documento ainda"
          description="Envie documentos para alimentar a base de conhecimento dos agentes."
        />
      )}
      {data && data.length > 0 && (
        <Card className="overflow-hidden rounded-xl border-border/60 shadow-sm">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Título</TableHead>
                <TableHead>Tipo</TableHead>
                <TableHead>Tamanho</TableHead>
                <TableHead>Chunks</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Enviado</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.map((d) => (
                <TableRow key={d.id}>
                  <TableCell className="font-medium">{d.title}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{d.type}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{d.sizeKb} KB</TableCell>
                  <TableCell className="text-sm">{d.chunks}</TableCell>
                  <TableCell>
                    <StatusBadge label={label[d.status]} tone={tone[d.status]} />
                  </TableCell>
                  <TableCell className="text-right text-sm text-muted-foreground">
                    {new Date(d.uploadedAt).toLocaleDateString("pt-BR")} · {d.uploadedBy}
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
