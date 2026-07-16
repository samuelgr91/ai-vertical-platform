import { createFileRoute } from "@tanstack/react-router";
import { useState, useEffect, useRef, useCallback } from "react";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileText,
  Loader2,
  MessageSquare,
  Mic,
  MicOff,
  Stethoscope,
  User,
} from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { useCopiloto, type CopilotoResult, type FonteRAG } from "@/hooks/useCopiloto";
import { apiFetch } from "@/services/api";

export const Route = createFileRoute("/_app/copiloto")({
  head: () => ({ meta: [{ title: "Copiloto de Consulta — AI Vertical Platform" }] }),
  component: CopilotoPage,
});

// ── History helpers ─────────────────────────────────────────────────────────

const HISTORY_KEY = "avp.copiloto.history";
const MAX_HISTORY = 5;

interface HistoryEntry {
  id: string;
  text: string;
  createdAt: string;
}

function loadHistory(): HistoryEntry[] {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]") as HistoryEntry[];
  } catch {
    return [];
  }
}

function saveHistory(text: string) {
  const history = loadHistory();
  const entry: HistoryEntry = {
    id: `h_${Date.now()}`,
    text: text.slice(0, 120),
    createdAt: new Date().toISOString(),
  };
  const next = [entry, ...history.filter((h) => h.text !== entry.text)].slice(0, MAX_HISTORY);
  localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
}

// ── Contact search ──────────────────────────────────────────────────────────

interface ContactResult {
  id: string;
  name: string;
  email?: string | null;
  phone?: string | null;
}

function useContactSearch() {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ContactResult[]>([]);
  const [selected, setSelected] = useState<ContactResult | null>(null);
  const [searching, setSearching] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (query.length < 2) {
      setResults([]);
      return;
    }
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      try {
        const data = await apiFetch<ContactResult[]>(`/contacts?search=${encodeURIComponent(query)}&limit=5`);
        setResults(data);
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 350);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query]);

  const pick = useCallback((c: ContactResult) => {
    setSelected(c);
    setQuery(c.name);
    setResults([]);
  }, []);

  const clear = useCallback(() => {
    setSelected(null);
    setQuery("");
    setResults([]);
  }, []);

  return { query, setQuery, results, selected, searching, pick, clear };
}

// ── TOOL_LABELS ─────────────────────────────────────────────────────────────

const TOOL_LABELS: Record<string, string> = {
  search_clinical_evidence: "Buscando evidências na base (PCDTs, CABs, diretrizes)...",
  rag_search: "Buscando em prontuários anteriores...",
  get_documents: "Consultando documentos clínicos...",
  generate_soap: "Estruturando prontuário SOAP...",
  suggest_cid10: "Mapeando CID-10...",
  draft_prescription: "Redigindo rascunho de receita...",
  generate_patient_instructions: "Preparando orientações ao paciente...",
};

// ── Collapsible section ─────────────────────────────────────────────────────

function Section({
  title,
  icon,
  children,
  defaultOpen = true,
  copyText,
}: {
  title: string;
  icon: React.ReactNode;
  children: React.ReactNode;
  defaultOpen?: boolean;
  copyText?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!copyText) return;
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard not available
    }
  };

  return (
    <Card className="rounded-xl border-border/60 shadow-sm">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            {icon}
            {title}
          </CardTitle>
          <div className="flex items-center gap-1">
            {copyText && (
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                onClick={handleCopy}
                title="Copiar"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
            )}
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              onClick={() => setOpen((v) => !v)}
              title={open ? "Recolher" : "Expandir"}
            >
              {open ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </Button>
          </div>
        </div>
      </CardHeader>
      {open && <CardContent className="pt-0">{children}</CardContent>}
    </Card>
  );
}

// ── Source badge ─────────────────────────────────────────────────────────────

function FonteBadge({ fonte }: { fonte: FonteRAG | string }) {
  const name = typeof fonte === "string" ? fonte : fonte.name;
  const url = typeof fonte === "string" ? undefined : (fonte.url || undefined);
  const page = typeof fonte === "string" ? undefined : (fonte.page ?? undefined);

  const href = url ? (page ? `${url}#page=${page}` : url) : undefined;

  const cls = "inline-flex items-center gap-1 rounded-full border border-indigo-300 bg-white px-2 py-0.5 text-[10px] text-indigo-700 dark:border-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300 transition-colors";

  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={`${cls} hover:border-indigo-500 hover:bg-indigo-50 dark:hover:bg-indigo-900/60 cursor-pointer underline-offset-2 hover:underline`}
        title={page ? `Abrir documento — pág. ${page}` : "Abrir documento"}
      >
        <BookOpen className="h-2.5 w-2.5 shrink-0" />
        {name}
        {page && <span className="opacity-60">p.{page}</span>}
      </a>
    );
  }
  return (
    <span className={cls}>
      <BookOpen className="h-2.5 w-2.5 shrink-0" />
      {name}
    </span>
  );
}

// ── Resposta Clínica Card ────────────────────────────────────────────────────

function RespostaClinicaCard({ resposta, fontes }: { resposta: string; fontes: (FonteRAG | string)[] }) {
  return (
    <div className="overflow-hidden rounded-xl border border-indigo-200 bg-indigo-50 shadow-sm dark:border-indigo-800 dark:bg-indigo-950/30">
      <div className="flex items-center justify-between border-b border-indigo-200 px-4 py-2.5 dark:border-indigo-800">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-indigo-600">
            <MessageSquare className="h-3.5 w-3.5 text-white" />
          </div>
          <span className="text-sm font-semibold text-indigo-900 dark:text-indigo-200">Resposta Clínica</span>
          <span className="rounded-full bg-indigo-600 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-white">
            IA
          </span>
        </div>
        <CopyBtn text={resposta} />
      </div>
      <div className="px-4 py-3">
        <p className="text-sm leading-relaxed text-indigo-900 whitespace-pre-line dark:text-indigo-100">{resposta}</p>
        {fontes.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-indigo-200/60 pt-3 dark:border-indigo-800/60">
            <BookOpen className="h-3 w-3 text-indigo-500 shrink-0" />
            <span className="text-[10px] font-semibold uppercase tracking-wider text-indigo-500">Fontes:</span>
            {fontes.map((f, i) => (
              <FonteBadge key={i} fonte={f} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Copy helpers ────────────────────────────────────────────────────────────

function soapToText(soap: CopilotoResult["soap"]): string {
  return [
    `S — Subjetivo:\n${soap.subjetivo}`,
    `O — Objetivo:\n${soap.objetivo}`,
    `A — Avaliação:\n${soap.avaliacao}`,
    `P — Plano:\n${soap.plano}`,
  ].join("\n\n");
}

function cid10ToText(cid10: CopilotoResult["cid10"]): string {
  return cid10.map((c) => `${c.codigo} — ${c.descricao}${c.principal ? " (principal)" : ""}`).join("\n");
}

function prescricaoToText(prescricao: NonNullable<CopilotoResult["prescricao"]>): string {
  const lines = [`Receituário: ${prescricao.tipo_receituario}`];
  for (const item of prescricao.itens) {
    lines.push(`\n${item.medicamento}\n  Dose: ${item.dose}\n  Posologia: ${item.posologia}\n  Duração: ${item.duracao}${item.observacoes ? `\n  Obs: ${item.observacoes}` : ""}`);
  }
  return lines.join("\n");
}

function orientacoesToText(orientacoes: CopilotoResult["orientacoes_paciente"]): string {
  const parts: string[] = [];
  if (orientacoes.instrucoes.length) parts.push("Instruções:\n" + orientacoes.instrucoes.map((i, n) => `${n + 1}. ${i}`).join("\n"));
  if (orientacoes.alertas.length) parts.push("Alertas:\n" + orientacoes.alertas.map((a) => `• ${a}`).join("\n"));
  if (orientacoes.retorno) parts.push(`Retorno: ${orientacoes.retorno}`);
  return parts.join("\n\n");
}

// ── CopyButton ───────────────────────────────────────────────────────────────

function CopyBtn({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(text).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }}
      className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
      {copied ? "Copiado" : "Copiar"}
    </button>
  );
}

// ── SOAP Card ────────────────────────────────────────────────────────────────

const SOAP_CONFIG = [
  { key: "subjetivo" as const, letter: "S", label: "Subjetivo", sub: "Queixa e história", accent: "bg-blue-50 border-blue-200 dark:bg-blue-950/20 dark:border-blue-800", letter_bg: "bg-blue-500" },
  { key: "objetivo"  as const, letter: "O", label: "Objetivo",  sub: "Exame e dados",   accent: "bg-emerald-50 border-emerald-200 dark:bg-emerald-950/20 dark:border-emerald-800", letter_bg: "bg-emerald-500" },
  { key: "avaliacao" as const, letter: "A", label: "Avaliação", sub: "Impressão clínica", accent: "bg-amber-50 border-amber-200 dark:bg-amber-950/20 dark:border-amber-800", letter_bg: "bg-amber-500" },
  { key: "plano"     as const, letter: "P", label: "Plano",     sub: "Condutas e exames", accent: "bg-violet-50 border-violet-200 dark:bg-violet-950/20 dark:border-violet-800", letter_bg: "bg-violet-500" },
];

function SoapCard({ soap }: { soap: CopilotoResult["soap"] }) {
  return (
    <div className="overflow-hidden rounded-xl border border-border/60 shadow-sm">
      <div className="flex items-center justify-between border-b border-border/60 bg-muted/30 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <FileText className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-semibold">Prontuário SOAP</span>
        </div>
        <CopyBtn text={soapToText(soap)} />
      </div>
      <div className="grid grid-cols-1 divide-y divide-border/40 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
        {SOAP_CONFIG.map((cfg) => (
          <div key={cfg.key} className={`p-4 ${cfg.accent} border`} style={{ borderWidth: 0 }}>
            <div className="mb-2 flex items-center gap-2">
              <span className={`flex h-6 w-6 items-center justify-center rounded-md text-xs font-bold text-white ${cfg.letter_bg}`}>
                {cfg.letter}
              </span>
              <div>
                <p className="text-xs font-semibold leading-tight">{cfg.label}</p>
                <p className="text-[10px] text-muted-foreground">{cfg.sub}</p>
              </div>
            </div>
            <p className="text-sm leading-relaxed text-foreground/90">{soap[cfg.key] || "—"}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── CID-10 Card ──────────────────────────────────────────────────────────────

function Cid10Card({ cid10 }: { cid10: CopilotoResult["cid10"] }) {
  if (!cid10.length) return null;
  return (
    <div className="overflow-hidden rounded-xl border border-border/60 shadow-sm">
      <div className="flex items-center justify-between border-b border-border/60 bg-muted/30 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="flex h-5 w-9 items-center justify-center rounded bg-foreground text-[10px] font-bold text-background">CID</span>
          <span className="text-sm font-semibold">Codificação CID-10</span>
        </div>
        <CopyBtn text={cid10ToText(cid10)} />
      </div>
      <div className="divide-y divide-border/40">
        {cid10.map((item) => (
          <div key={item.codigo} className="flex items-center gap-3 px-4 py-3">
            <span className={`shrink-0 rounded-lg px-2.5 py-1 font-mono text-sm font-bold tracking-wide ${item.principal ? "bg-foreground text-background" : "bg-muted text-muted-foreground"}`}>
              {item.codigo}
            </span>
            <span className="flex-1 text-sm">{item.descricao}</span>
            {item.principal && (
              <Badge className="shrink-0 rounded-full bg-amber-100 px-2 text-[10px] text-amber-700 dark:bg-amber-900/40 dark:text-amber-400" variant="outline">
                principal
              </Badge>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Prescription Card ────────────────────────────────────────────────────────

function PrescricaoCard({ prescricao }: { prescricao: NonNullable<CopilotoResult["prescricao"]> }) {
  return (
    <div className="overflow-hidden rounded-xl border border-border/60 shadow-sm">
      <div className="flex items-center justify-between border-b border-border/60 bg-muted/30 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="flex h-5 w-6 items-center justify-center rounded bg-emerald-600 text-[10px] font-bold italic text-white">Rx</span>
          <span className="text-sm font-semibold">Rascunho de Receita</span>
          <Badge variant="outline" className="rounded-full px-1.5 py-0 text-[10px] capitalize">
            {prescricao.tipo_receituario}
          </Badge>
        </div>
        <CopyBtn text={prescricaoToText(prescricao)} />
      </div>
      {prescricao.requer_validacao_medica && (
        <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 dark:border-amber-800 dark:bg-amber-950/30">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <p className="text-xs font-medium text-amber-700 dark:text-amber-400">Requer validação e assinatura do médico responsável</p>
        </div>
      )}
      <div className="divide-y divide-border/40">
        {prescricao.itens.map((item, i) => (
          <div key={i} className="px-4 py-3">
            <p className="font-medium text-sm">{item.medicamento}</p>
            <div className="mt-1.5 flex flex-wrap gap-2">
              {item.dose && <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"><span className="font-medium text-foreground">Dose:</span> {item.dose}</span>}
              {item.posologia && <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"><span className="font-medium text-foreground">Posologia:</span> {item.posologia}</span>}
              {item.duracao && <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"><span className="font-medium text-foreground">Duração:</span> {item.duracao}</span>}
            </div>
            {item.observacoes && <p className="mt-1 text-xs italic text-muted-foreground">{item.observacoes}</p>}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Patient Instructions Card ────────────────────────────────────────────────

function OrientacoesCard({ orientacoes }: { orientacoes: CopilotoResult["orientacoes_paciente"] }) {
  const hasContent = orientacoes.instrucoes.length || orientacoes.alertas.length || orientacoes.retorno;
  if (!hasContent) return null;
  return (
    <div className="overflow-hidden rounded-xl border border-border/60 shadow-sm">
      <div className="flex items-center justify-between border-b border-border/60 bg-muted/30 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <User className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-semibold">{orientacoes.titulo || "Orientações ao Paciente"}</span>
        </div>
        <CopyBtn text={orientacoesToText(orientacoes)} />
      </div>
      <div className="p-4 space-y-4">
        {orientacoes.instrucoes.length > 0 && (
          <ol className="space-y-2">
            {orientacoes.instrucoes.map((inst, i) => (
              <li key={i} className="flex items-start gap-3 text-sm">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-foreground/10 text-[11px] font-bold">
                  {i + 1}
                </span>
                <span className="leading-relaxed">{inst}</span>
              </li>
            ))}
          </ol>
        )}
        {orientacoes.alertas.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Sinais de Alarme</p>
            {orientacoes.alertas.map((alerta, i) => (
              <div key={i} className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-800 dark:bg-red-950/30">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" />
                <span className="text-xs text-red-700 dark:text-red-400">{alerta}</span>
              </div>
            ))}
          </div>
        )}
        {orientacoes.retorno && (
          <div className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 dark:border-blue-800 dark:bg-blue-950/20">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-blue-600 dark:text-blue-400 shrink-0">Retorno</span>
            <span className="text-xs text-blue-700 dark:text-blue-400">{orientacoes.retorno}</span>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Web Speech API types ────────────────────────────────────────────────────

declare global {
  interface Window {
    SpeechRecognition?: new () => SpeechRecognitionInstance;
    webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
  }
}

interface SpeechRecognitionInstance extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onend: (() => void) | null;
}

interface SpeechRecognitionEvent extends Event {
  results: SpeechRecognitionResultList;
}

// ── Main page ───────────────────────────────────────────────────────────────

function CopilotoPage() {
  const { result, partial, isLoading, currentStep, error, run, reset } = useCopiloto();
  const [text, setText] = useState("");
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [isListening, setIsListening] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [micError, setMicError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const preDictationRef = useRef("");
  const contact = useContactSearch();

  const hasSpeech =
    typeof window !== "undefined" &&
    (!!window.SpeechRecognition || !!window.webkitSpeechRecognition);

  useEffect(() => {
    setHistory(loadHistory());
  }, []);

  const handleRun = async () => {
    if (!text.trim() || isLoading) return;
    saveHistory(text);
    setHistory(loadHistory());
    setSaved(false);
    await run(text);
  };

  const handleReset = () => {
    reset();
    setText("");
    setSaved(false);
  };

  const toggleMic = () => {
    if (!hasSpeech) return;
    const SpeechRecognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
    if (!SpeechRecognition) return;

    if (isListening) {
      recognitionRef.current?.stop();
      setIsListening(false);
      setInterimText("");
      return;
    }

    setMicError(null);
    preDictationRef.current = text;

    const recognition = new SpeechRecognition();
    recognition.lang = "pt-BR";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognitionRef.current = recognition;

    recognition.onresult = (event: SpeechRecognitionEvent) => {
      let finalTranscript = "";
      let interimTranscript = "";
      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) {
          finalTranscript += result[0].transcript;
        } else {
          interimTranscript += result[0].transcript;
        }
      }
      const prefix = preDictationRef.current;
      const separator = prefix && finalTranscript ? " " : "";
      setText(prefix + separator + finalTranscript);
      setInterimText(interimTranscript);
    };

    recognition.onerror = (event: Event) => {
      const err = (event as Event & { error?: string }).error;
      if (err === "not-allowed" || err === "permission-denied") {
        setMicError("Permissão de microfone negada. Habilite nas configurações do navegador.");
      } else if (err === "no-speech") {
        setMicError("Nenhuma fala detectada. Tente novamente.");
      }
      setIsListening(false);
      setInterimText("");
    };

    recognition.onend = () => {
      setIsListening(false);
      setInterimText("");
    };

    recognition.start();
    setIsListening(true);
  };

  const handleSaveProntuario = async () => {
    if (!result || !contact.selected) return;
    setSaving(true);
    try {
      await apiFetch(`/contacts/${contact.selected.id}/notes`, {
        method: "POST",
        body: {
          title: "Prontuário SOAP — Copiloto de Consulta",
          content: soapToText(result.soap),
          type: "consultation",
          metadata: {
            cid10: result.cid10,
            prescricao: result.prescricao,
            orientacoes: result.orientacoes_paciente,
            fontes_rag: result.fontes_rag,
          },
        },
      });
      setSaved(true);
    } catch {
      // silently fail — user can copy manually
    } finally {
      setSaving(false);
    }
  };

  const showOutput = isLoading || !!result || !!error || !!partial.raw_tokens;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Copiloto de Consulta"
        description="Descreva a consulta em texto livre. O Copiloto gera prontuário SOAP, CID-10, receita e orientações ao paciente."
        actions={
          result ? (
            <Button size="sm" variant="outline" onClick={handleReset}>
              Nova consulta
            </Button>
          ) : undefined
        }
      />

      <div className="grid gap-6 lg:grid-cols-2">
        {/* ── Left column: input ─────────────────────────────────────────── */}
        <div className="space-y-4">
          {/* Patient search */}
          <div className="relative">
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <User className="h-3.5 w-3.5" />
              Paciente (opcional)
            </label>
            <div className="relative">
              <Input
                value={contact.query}
                onChange={(e) => contact.setQuery(e.target.value)}
                placeholder="Buscar por nome, e-mail ou telefone..."
                className="pr-8"
              />
              {contact.selected && (
                <button
                  type="button"
                  onClick={contact.clear}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  title="Remover paciente"
                >
                  ×
                </button>
              )}
            </div>
            {contact.searching && (
              <p className="mt-1 text-xs text-muted-foreground">Buscando...</p>
            )}
            {contact.results.length > 0 && (
              <div className="absolute z-10 mt-1 w-full rounded-md border border-border bg-background shadow-lg">
                {contact.results.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => contact.pick(c)}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted"
                  >
                    <User className="h-3.5 w-3.5 text-muted-foreground" />
                    <span className="font-medium">{c.name}</span>
                    {c.email && (
                      <span className="text-xs text-muted-foreground">{c.email}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Consultation textarea */}
          <div>
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Stethoscope className="h-3.5 w-3.5" />
              Narrativa da consulta
            </label>
            <div className="relative">
              <Textarea
                value={text}
                onChange={(e) => { setText(e.target.value); preDictationRef.current = e.target.value; if (micError) setMicError(null); }}
                placeholder="Paciente de 45 anos, queixa de dor epigástrica há 3 dias, piora após alimentação. Nega febre. PA 130/85, FC 78, abdome tenso em epigástrio..."
                className="min-h-[200px] resize-y text-sm leading-relaxed"
                disabled={isLoading}
              />
              {interimText && (
                <p className="pointer-events-none absolute bottom-3 left-3 right-3 text-sm text-muted-foreground/60 italic">
                  {interimText}
                </p>
              )}
            </div>
          </div>

          {/* Actions */}
          <div className="flex items-center gap-2">
            <Button
              onClick={handleRun}
              disabled={isLoading || !text.trim()}
              className="flex-1 gap-2"
            >
              {isLoading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Processando...
                </>
              ) : (
                <>
                  <Stethoscope className="h-4 w-4" />
                  Gerar documentos
                </>
              )}
            </Button>

            {hasSpeech && (
              <Button
                type="button"
                size="icon"
                variant={isListening ? "destructive" : "outline"}
                onClick={toggleMic}
                title={isListening ? "Parar gravação" : "Ditar consulta"}
                disabled={isLoading}
              >
                {isListening ? (
                  <MicOff className="h-4 w-4" />
                ) : (
                  <Mic className="h-4 w-4" />
                )}
              </Button>
            )}
          </div>

          {isListening && (
            <p className="flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
              <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-red-500" />
              Gravando... fale normalmente. Clique no microfone para parar.
            </p>
          )}

          {micError && !isListening && (
            <p className="flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              {micError}
            </p>
          )}

          {/* Recent history */}
          {history.length > 0 && !isLoading && (
            <div>
              <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Histórico recente
              </p>
              <div className="space-y-1.5">
                {history.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => setText(h.text)}
                    className="block w-full truncate rounded-md border border-border/40 bg-muted/30 px-3 py-2 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {h.text}...
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* ── Right column: output ───────────────────────────────────────── */}
        {showOutput && (
          <div className="space-y-4">
            {/* Loading */}
            {isLoading && (
              <div className="flex flex-col items-center gap-4 rounded-xl border border-border/60 bg-muted/20 py-12 text-center">
                <div className="relative">
                  <Stethoscope className="h-10 w-10 text-muted-foreground/30" />
                  <Loader2 className="absolute -right-1 -top-1 h-5 w-5 animate-spin text-muted-foreground" />
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-medium">Analisando consulta...</p>
                  {currentStep && (
                    <p className="text-xs text-muted-foreground">{currentStep}</p>
                  )}
                </div>
                <div className="flex gap-1.5">
                  {["SOAP", "CID-10", "Rx", "Orientações"].map((step, i) => (
                    <span key={step} className={`rounded-full px-2.5 py-0.5 text-[10px] font-medium transition-colors ${i === 0 && currentStep ? "bg-foreground text-background" : "bg-muted text-muted-foreground"}`}>
                      {step}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Error */}
            {error && !isLoading && (
              <div className="flex items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                <div>
                  <p className="text-sm font-medium text-destructive">Erro ao processar</p>
                  <p className="text-xs text-destructive/80">{error}</p>
                </div>
              </div>
            )}

            {/* Results */}
            {result && !isLoading && (
              <>
                {/* Disclaimer */}
                <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 dark:border-amber-800 dark:bg-amber-950/30">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  <p className="text-xs text-amber-700 dark:text-amber-400">
                    Rascunho gerado por IA — valide e assine antes de usar
                  </p>
                </div>

                {result.resposta_clinica && (
                  <RespostaClinicaCard
                    resposta={result.resposta_clinica}
                    fontes={result.fontes_rag}
                  />
                )}

                <SoapCard soap={result.soap} />
                <Cid10Card cid10={result.cid10} />
                {result.prescricao && <PrescricaoCard prescricao={result.prescricao} />}
                <OrientacoesCard orientacoes={result.orientacoes_paciente} />

                {/* Fontes quando não há resposta clínica */}
                {!result.resposta_clinica && result.fontes_rag.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 px-1">
                    <BookOpen className="h-3 w-3 text-muted-foreground shrink-0" />
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Base consultada:</span>
                    {result.fontes_rag.map((f, i) => (
                      <FonteBadge key={i} fonte={f} />
                    ))}
                  </div>
                )}

                {/* Save to patient record */}
                {contact.selected && (
                  <Button
                    onClick={handleSaveProntuario}
                    disabled={saving || saved}
                    className="w-full gap-2"
                    variant={saved ? "outline" : "default"}
                  >
                    {saving ? (
                      <><Loader2 className="h-4 w-4 animate-spin" />Salvando...</>
                    ) : saved ? (
                      <><Check className="h-4 w-4 text-emerald-500" />Salvo no prontuário de {contact.selected.name}</>
                    ) : (
                      <><FileText className="h-4 w-4" />Salvar no prontuário de {contact.selected.name}</>
                    )}
                  </Button>
                )}
              </>
            )}
          </div>
        )}

        {/* Placeholder when no output yet */}
        {!showOutput && (
          <div className="hidden lg:flex flex-col items-center justify-center rounded-xl border border-dashed border-border/60 bg-muted/20 p-10 text-center">
            <Stethoscope className="mb-3 h-10 w-10 text-muted-foreground/40" />
            <p className="text-sm font-medium text-muted-foreground">
              Preencha a narrativa da consulta e clique em{" "}
              <span className="font-semibold text-foreground">Gerar documentos</span>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              O Copiloto irá gerar SOAP, CID-10, receita e orientações.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
