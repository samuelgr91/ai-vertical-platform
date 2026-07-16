import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState, type ChangeEvent, type DragEvent } from "react";
import { ArrowLeft, CheckCircle2, Loader2, Upload, X } from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { documentService } from "@/services/documentService";

export const Route = createFileRoute("/_app/documents/upload")({
  head: () => ({ meta: [{ title: "Upload de documentos — AI Vertical Platform" }] }),
  component: UploadPage,
});

interface QueueItem {
  id: string;
  file: File;
  name: string;
  sizeKb: number;
  type: string;
  progress: number;
  done: boolean;
  error: string | null;
}

function UploadPage() {
  const navigate = useNavigate();
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);

  function addFiles(files: FileList | null) {
    if (!files) return;
    const items: QueueItem[] = Array.from(files).map((f) => ({
      id: `${Date.now()}_${f.name}`,
      file: f,
      name: f.name,
      sizeKb: Math.round(f.size / 1024),
      type: f.name.split(".").pop()?.toUpperCase() ?? "Documento",
      progress: 0,
      done: false,
      error: null,
    }));
    setQueue((q) => [...items, ...q]);
  }

  async function startUpload() {
    setUploading(true);
    for (const item of queue.filter((i) => !i.done && !i.error)) {
      // Animate progress bar while uploading
      const tick = setInterval(() => {
        setQueue((q) =>
          q.map((i) =>
            i.id === item.id && i.progress < 85 ? { ...i, progress: i.progress + 15 } : i,
          ),
        );
      }, 150);

      try {
        await documentService.upload(item.file);
        clearInterval(tick);
        setQueue((q) =>
          q.map((i) => (i.id === item.id ? { ...i, progress: 100, done: true } : i)),
        );
      } catch (err) {
        clearInterval(tick);
        const msg = err instanceof Error ? err.message : "Erro no upload";
        setQueue((q) =>
          q.map((i) => (i.id === item.id ? { ...i, progress: 0, error: msg } : i)),
        );
      }
    }
    setUploading(false);
  }

  function onDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setDragOver(false);
    addFiles(e.dataTransfer.files);
  }

  function onChange(e: ChangeEvent<HTMLInputElement>) {
    addFiles(e.target.files);
  }

  const allDone = queue.length > 0 && queue.every((i) => i.done || i.error);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Upload de documentos"
        description="Arraste e solte arquivos ou selecione do disco. Eles serão chunked e indexados via RAG."
        actions={
          <Button asChild variant="outline" size="sm">
            <Link to="/documents">
              <ArrowLeft className="mr-2 h-4 w-4" />
              Voltar
            </Link>
          </Button>
        }
      />

      <Card className="rounded-xl border-border/60 shadow-sm">
        <CardContent className="p-6">
          <label
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={onDrop}
            className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-12 text-center transition ${
              dragOver ? "border-foreground bg-muted/50" : "border-border bg-muted/20 hover:bg-muted/40"
            }`}
          >
            <div className="rounded-full bg-muted p-3">
              <Upload className="h-5 w-5 text-muted-foreground" />
            </div>
            <p className="mt-3 text-sm font-medium">Arraste arquivos aqui ou clique para selecionar</p>
            <p className="mt-1 text-xs text-muted-foreground">PDF, DOCX, XLSX, TXT — até 25 MB por arquivo</p>
            <input type="file" multiple className="hidden" onChange={onChange} accept=".pdf,.docx,.xlsx,.txt,.csv" />
          </label>
        </CardContent>
      </Card>

      {queue.length > 0 && (
        <Card className="rounded-xl border-border/60 shadow-sm">
          <CardContent className="p-5">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <p className="text-sm font-semibold">Fila de envio ({queue.length})</p>
                <p className="text-xs text-muted-foreground">Os documentos entram em "Processando" após o upload</p>
              </div>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setQueue([])} disabled={uploading}>
                  Limpar
                </Button>
                <Button size="sm" onClick={startUpload} disabled={uploading || allDone}>
                  {uploading ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Enviando…</> : "Enviar tudo"}
                </Button>
              </div>
            </div>
            <ul className="space-y-3">
              {queue.map((item) => (
                <li key={item.id} className={`rounded-lg border p-3 ${item.error ? "border-destructive/40 bg-destructive/5" : "border-border/60 bg-card"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{item.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {item.sizeKb} KB · {item.type}
                        {item.error && <span className="ml-2 text-destructive">{item.error}</span>}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {item.done ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                      ) : item.progress > 0 ? (
                        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                      ) : (
                        <button
                          onClick={() => setQueue((q) => q.filter((i) => i.id !== item.id))}
                          className="text-muted-foreground hover:text-foreground"
                          disabled={uploading}
                        >
                          <X className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                  {item.progress > 0 && !item.done && (
                    <Progress value={item.progress} className="mt-2 h-1.5" />
                  )}
                </li>
              ))}
            </ul>
            {allDone && (
              <p className="mt-4 text-center">
                <Button variant="link" size="sm" onClick={() => navigate({ to: "/documents" })}>
                  Ver na biblioteca →
                </Button>
              </p>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
