import { createFileRoute } from "@tanstack/react-router";
import { useState, useRef, useEffect, useCallback } from "react";
import {
  ArrowLeft,
  Battery,
  Camera,
  Check,
  CheckCheck,
  CircleDashed,
  FileAudio,
  Loader2,
  Mic,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Upload,
  User,
  Video,
  Wifi,
} from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/services/api";

export const Route = createFileRoute("/_app/ingles_/studio")({
  head: () => ({ meta: [{ title: "Studio TikTok — Tutor de Inglês" }] }),
  component: StudioPage,
});

// ── Types ──────────────────────────────────────────────────────────────────────

interface Contact {
  id: string;
  name: string;
  phone?: string | null;
}

interface VideoSegment {
  index: number;
  start: number;
  end: number;
  text: string;
  bot_reply: string;
  tool_calls: { tool_name: string; status: string }[];
}

interface AnalyzeResponse {
  duration: number;
  language: string | null;
  full_transcript: string;
  segments: VideoSegment[];
}

type StageKey = "uploading" | "extracting" | "transcribing" | "segmenting" | "tutor" | "ready";

interface StageState {
  key: StageKey;
  label: string;
  detail?: string;
  status: "pending" | "active" | "done";
}

const AI_URL = import.meta.env.VITE_AI_SERVICE_URL ?? "http://localhost:8000";

const DEFAULT_CONTACT_PHONE = "553186167947";

// ── Contact picker (slim variant) ──────────────────────────────────────────────

function ContactPicker({
  selected,
  onSelect,
}: {
  selected: Contact | null;
  onSelect: (c: Contact | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(false);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (query.length < 2) { setResults([]); return; }
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(async () => {
      setLoading(true);
      try {
        const data = await apiFetch<Contact[]>(`/contacts?search=${encodeURIComponent(query)}&limit=6`);
        setResults(data);
      } catch { setResults([]); }
      finally { setLoading(false); }
    }, 350);
  }, [query]);

  if (selected) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2">
        <User className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="flex-1 text-sm font-medium">{selected.name}</span>
        <button
          type="button"
          onClick={() => { onSelect(null); setQuery(""); setResults([]); }}
          className="text-xs text-muted-foreground hover:text-foreground"
        >
          trocar
        </button>
      </div>
    );
  }

  return (
    <div className="relative">
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Buscar aluno..."
        className="w-full rounded-lg border border-border/60 bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
      />
      {loading && (
        <Loader2 className="absolute right-3 top-2.5 h-4 w-4 animate-spin text-muted-foreground" />
      )}
      {results.length > 0 && (
        <div className="absolute z-20 mt-1 w-full rounded-md border border-border bg-background shadow-lg">
          {results.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => { onSelect(c); setQuery(c.name); setResults([]); }}
              className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm hover:bg-muted"
            >
              <User className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="font-medium">{c.name}</span>
              {c.phone && <span className="text-xs text-muted-foreground">{c.phone}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ── iPhone + WhatsApp mockup ───────────────────────────────────────────────────

function nowHHMM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

interface ChatItem {
  role: "user" | "assistant" | "typing";
  text?: string;
  segmentIndex?: number;
}

function WhatsAppMockup({
  contactName,
  items,
  scrollKey,
}: {
  contactName: string;
  items: ChatItem[];
  scrollKey: number;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
    }
  }, [scrollKey]);

  return (
    <div className="relative mx-auto h-full w-full max-w-[320px] overflow-hidden rounded-[42px] border-[10px] border-black bg-black shadow-2xl">
      {/* Notch */}
      <div className="absolute left-1/2 top-0 z-30 h-6 w-32 -translate-x-1/2 rounded-b-2xl bg-black" />

      {/* Screen */}
      <div className="flex h-full flex-col bg-[#0b141a]">
        {/* Status bar */}
        <div className="flex items-center justify-between bg-[#202c33] px-5 pb-1 pt-2 text-[10px] font-semibold text-white">
          <span>{nowHHMM()}</span>
          <div className="flex items-center gap-1">
            <Wifi className="h-3 w-3" />
            <Battery className="h-3.5 w-3.5" />
          </div>
        </div>

        {/* WA header */}
        <div className="flex items-center gap-2 bg-[#202c33] px-3 py-2 text-white">
          <ArrowLeft className="h-4 w-4" />
          <div className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-600 text-xs font-bold">
            {contactName.charAt(0).toUpperCase()}
          </div>
          <div className="flex flex-1 flex-col">
            <span className="text-sm font-semibold leading-tight">{contactName}</span>
            <span className="text-[10px] text-white/60">online</span>
          </div>
        </div>

        {/* Chat area — WA wallpaper colour */}
        <div
          ref={listRef}
          className="flex-1 space-y-2 overflow-y-auto px-2.5 py-3"
          style={{ backgroundColor: "#0b141a", backgroundImage: "radial-gradient(rgba(255,255,255,0.03) 1px, transparent 1px)", backgroundSize: "6px 6px" }}
        >
          {items.length === 0 && (
            <div className="mt-10 text-center text-xs text-white/30">
              Pressione play para iniciar
            </div>
          )}
          {items.map((m, i) => {
            if (m.role === "typing") {
              return (
                <div key={i} className="flex animate-in fade-in slide-in-from-bottom-2 duration-300">
                  <div className="rounded-2xl rounded-tl-sm bg-[#202c33] px-3 py-2">
                    <div className="flex gap-1">
                      {[0, 1, 2].map((d) => (
                        <span
                          key={d}
                          className="h-1.5 w-1.5 animate-bounce rounded-full bg-white/60"
                          style={{ animationDelay: `${d * 150}ms` }}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              );
            }
            const isUser = m.role === "user";
            return (
              <div key={i} className={`flex animate-in fade-in slide-in-from-bottom-2 duration-300 ${isUser ? "justify-end" : "justify-start"}`}>
                <div
                  className={`max-w-[78%] whitespace-pre-wrap break-words rounded-2xl px-2.5 py-1.5 text-[13px] leading-snug shadow-sm ${
                    isUser
                      ? "rounded-tr-sm bg-[#005c4b] text-white"
                      : "rounded-tl-sm bg-[#202c33] text-white"
                  }`}
                >
                  {m.text}
                  <div className={`mt-0.5 flex items-center justify-end gap-1 text-[9px] ${isUser ? "text-white/60" : "text-white/40"}`}>
                    <span>{nowHHMM()}</span>
                    {isUser && <CheckCheck className="h-2.5 w-2.5 text-sky-400" />}
                    {!isUser && <Check className="h-2.5 w-2.5" />}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* WA input bar (decorative) */}
        <div className="flex items-center gap-2 bg-[#202c33] px-2 py-2">
          <Plus className="h-5 w-5 text-white/60" />
          <div className="flex-1 rounded-full bg-[#2a3942] px-3 py-1.5 text-[11px] text-white/40">
            Mensagem
          </div>
          <div className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-600">
            <Mic className="h-3.5 w-3.5 text-white" />
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Main page ──────────────────────────────────────────────────────────────────

function StudioPage() {
  const [contact, setContact] = useState<Contact | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<AnalyzeResponse | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [stages, setStages] = useState<StageState[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [recordingMode, setRecordingMode] = useState(false);
  const [revealedIndex, setRevealedIndex] = useState(-1);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [scrollKey, setScrollKey] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);

  // Pre-select default contact (Samuel Reis — used in WhatsApp)
  useEffect(() => {
    if (contact) return;
    apiFetch<Contact[]>(`/contacts?search=${DEFAULT_CONTACT_PHONE}&limit=1`)
      .then((rows) => { if (rows[0]) setContact(rows[0]); })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    setFile(f);
    setVideoUrl(URL.createObjectURL(f));
    setAnalysis(null);
    setItems([]);
    setRevealedIndex(-1);
    setError(null);
  };

  useEffect(() => {
    return () => {
      if (videoUrl) URL.revokeObjectURL(videoUrl);
    };
  }, [videoUrl]);

  const analyze = useCallback(async (f: File, c: Contact) => {
    setAnalyzing(true);
    setError(null);
    setAnalysis(null);
    setItems([]);
    setRevealedIndex(-1);

    const initialStages: StageState[] = [
      { key: "uploading", label: "Enviando vídeo", status: "active" },
      { key: "extracting", label: "Extraindo áudio do vídeo", status: "pending" },
      { key: "transcribing", label: "Transcrevendo áudio (Whisper)", status: "pending" },
      { key: "segmenting", label: "Dividindo em frases inteligentes", status: "pending" },
      { key: "tutor", label: "Gerando respostas do tutor", status: "pending" },
      { key: "ready", label: "Pronto para gravar", status: "pending" },
    ];
    setStages(initialStages);

    const setStage = (key: StageKey, patch: Partial<StageState>) => {
      setStages((prev) =>
        prev.map((s) => (s.key === key ? { ...s, ...patch } : s)),
      );
    };
    const completeStage = (key: StageKey, detail?: string) => {
      setStages((prev) =>
        prev.map((s) => (s.key === key ? { ...s, status: "done", detail: detail ?? s.detail } : s)),
      );
    };

    try {
      const form = new FormData();
      form.append("file", f);
      form.append("contact_id", c.id);
      form.append("tenant_id", "");
      const res = await fetch(`${AI_URL}/tutor/studio/analyze-video`, {
        method: "POST",
        body: form,
      });
      if (!res.ok || !res.body) {
        const txt = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}: ${txt || "stream indisponível"}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let finalResult: AnalyzeResponse | null = null;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (!line) continue;
          let evt: Record<string, unknown>;
          try { evt = JSON.parse(line); } catch { continue; }
          const stage = evt.stage as string;

          if (stage === "uploaded") {
            const mb = ((evt.bytes as number) / 1024 / 1024).toFixed(1);
            completeStage("uploading", `${mb} MB recebidos`);
            setStage("extracting", { status: "active", detail: "ffmpeg → mp3 mono 16kHz" });
          } else if (stage === "extracting_audio") {
            setStage("extracting", { status: "active", detail: "ffmpeg → mp3 mono 16kHz" });
          } else if (stage === "audio_ready") {
            const kb = ((evt.bytes as number) / 1024).toFixed(0);
            completeStage("extracting", `${kb} KB de áudio`);
            setStage("transcribing", { status: "active", detail: "Whisper processando..." });
          } else if (stage === "transcribing") {
            setStage("transcribing", { status: "active", detail: "Whisper processando..." });
          } else if (stage === "transcribed") {
            const dur = (evt.duration as number)?.toFixed(1) ?? "?";
            const lang = (evt.language as string) ?? "?";
            completeStage("transcribing", `${dur}s · idioma ${lang}`);
            setStage("segmenting", { status: "active" });
          } else if (stage === "segmenting") {
            setStage("segmenting", { status: "active", detail: "Agrupando por sentenças..." });
          } else if (stage === "segments") {
            const count = evt.count as number;
            completeStage("segmenting", `${count} frase${count === 1 ? "" : "s"}`);
            setStage("tutor", { status: "active", detail: `0/${count}` });
          } else if (stage === "tutor_start") {
            const idx = (evt.index as number) + 1;
            const total = evt.total as number;
            setStage("tutor", { status: "active", detail: `${idx}/${total} — “${(evt.text as string).slice(0, 50)}...”` });
          } else if (stage === "tutor_done") {
            const idx = (evt.index as number) + 1;
            const total = evt.total as number;
            setStage("tutor", { status: "active", detail: `${idx}/${total} respondidos` });
            // Push segment into a partial analysis so segments list updates live
            const seg = evt.segment as VideoSegment;
            setAnalysis((prev) => {
              const base = prev ?? { duration: 0, language: null, full_transcript: "", segments: [] };
              return { ...base, segments: [...base.segments, seg] };
            });
          } else if (stage === "done") {
            finalResult = evt.result as AnalyzeResponse;
          } else if (stage === "error") {
            throw new Error((evt.message as string) ?? "Erro no processamento");
          }
        }
      }

      if (!finalResult) throw new Error("Stream encerrou sem resultado");
      completeStage("tutor", `${finalResult.segments.length} resposta${finalResult.segments.length === 1 ? "" : "s"}`);
      completeStage("ready", "Aperte play para gravar");
      setAnalysis(finalResult);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro desconhecido");
      setStages((prev) => prev.map((s) => (s.status === "active" ? { ...s, status: "pending" } : s)));
    } finally {
      setAnalyzing(false);
    }
  }, []);

  // Auto-run analysis as soon as a file is attached and we know the student
  useEffect(() => {
    if (file && contact && !analysis && !analyzing) {
      void analyze(file, contact);
    }
  }, [file, contact, analysis, analyzing, analyze]);

  // Reveal segments in sync with playback
  useEffect(() => {
    if (!analysis) return;
    const next = revealedIndex + 1;
    const nextSeg = analysis.segments[next];
    if (!nextSeg) return;
    if (currentTime >= nextSeg.start) {
      // Push user bubble immediately, then a typing indicator, then the reply
      setItems((prev) => [...prev, { role: "user", text: nextSeg.text, segmentIndex: next }, { role: "typing" }]);
      setScrollKey((k) => k + 1);
      // Typing duration scales with reply length (feels more natural)
      const typingMs = Math.min(2500, Math.max(700, nextSeg.bot_reply.length * 22));
      const reveal = setTimeout(() => {
        setItems((prev) => {
          const cleaned = prev.filter((p) => p.role !== "typing");
          return [...cleaned, { role: "assistant", text: nextSeg.bot_reply, segmentIndex: next }];
        });
        setScrollKey((k) => k + 1);
      }, typingMs);
      setRevealedIndex(next);
      return () => clearTimeout(reveal);
    }
  }, [currentTime, analysis, revealedIndex]);

  const resetTimeline = useCallback(() => {
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.currentTime = 0;
    }
    setItems([]);
    setRevealedIndex(-1);
    setCurrentTime(0);
    setPlaying(false);
  }, []);

  const togglePlay = () => {
    if (!videoRef.current) return;
    if (playing) videoRef.current.pause();
    else void videoRef.current.play();
  };

  const contactName = contact?.name ?? "Tutor de Inglês";

  return (
    <div className="flex h-[calc(100vh-5rem)] flex-col gap-4">
      {!recordingMode && (
        <PageHeader
          title="Studio TikTok"
          description="Faça upload de um vídeo, o tutor transcreve e gera o chat 9:16 sincronizado para você gravar a tela."
          actions={
            <Button
              size="sm"
              variant="outline"
              onClick={() => setRecordingMode(true)}
              disabled={!analysis}
              className="gap-1.5"
            >
              <Camera className="h-3.5 w-3.5" />
              Modo gravação
            </Button>
          }
        />
      )}

      <div className="flex flex-1 gap-4 overflow-hidden">
        {/* ── Left panel: controls ─────────────────────────────────────── */}
        {!recordingMode && (
          <div className="flex w-80 shrink-0 flex-col gap-4 overflow-y-auto pr-1">
            <div className="space-y-2">
              <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <User className="h-3.5 w-3.5" />
                Aluno (define perfil e nível)
              </label>
              <ContactPicker selected={contact} onSelect={setContact} />
            </div>

            <div className="space-y-2">
              <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Video className="h-3.5 w-3.5" />
                Vídeo
              </label>
              <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/60 bg-muted/10 px-4 py-6 text-center transition hover:border-emerald-500/40 hover:bg-emerald-500/5">
                <Upload className="h-6 w-6 text-muted-foreground/60" />
                <span className="text-xs font-medium">
                  {file ? file.name : "Clique para enviar vídeo"}
                </span>
                <span className="text-[10px] text-muted-foreground">mp4, mov, webm</span>
                <input
                  type="file"
                  accept="video/*,audio/*"
                  onChange={onFileChange}
                  className="hidden"
                />
              </label>
            </div>

            {file && contact && (
              <Button
                onClick={() => void analyze(file, contact)}
                disabled={analyzing}
                variant="outline"
                size="sm"
                className="gap-2"
              >
                {analyzing ? (
                  <><Loader2 className="h-4 w-4 animate-spin" /> Processando...</>
                ) : analysis ? (
                  <>Reprocessar</>
                ) : (
                  <>Iniciar processamento</>
                )}
              </Button>
            )}

            {error && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600">
                {error}
              </div>
            )}

            {analysis && (
              <div className="space-y-3 rounded-xl border border-border/60 bg-card p-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold">Análise pronta</span>
                  <span className="text-muted-foreground">
                    {analysis.segments.length} segmentos · {analysis.duration.toFixed(1)}s
                  </span>
                </div>
                <div className="max-h-64 space-y-2 overflow-y-auto pr-1 text-[11px]">
                  {analysis.segments.map((s) => {
                    const active = revealedIndex >= s.index;
                    return (
                      <div
                        key={s.index}
                        className={`rounded-md border px-2 py-1.5 transition ${
                          active ? "border-emerald-500/40 bg-emerald-500/5" : "border-border/40 bg-muted/20"
                        }`}
                      >
                        <p className="font-mono text-[9px] text-muted-foreground">
                          {s.start.toFixed(1)}s → {s.end.toFixed(1)}s
                        </p>
                        <p className="mt-0.5 font-medium">{s.text}</p>
                        <p className="mt-1 text-muted-foreground">→ {s.bot_reply}</p>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── Right panel: 9:16 stage ──────────────────────────────────── */}
        <div className={`flex flex-1 items-center justify-center overflow-hidden ${recordingMode ? "bg-black" : "rounded-xl border border-border/60 bg-card shadow-sm"}`}>
          {recordingMode && (
            <button
              type="button"
              onClick={() => setRecordingMode(false)}
              className="absolute right-4 top-4 z-50 rounded-full bg-white/10 px-3 py-1 text-xs text-white backdrop-blur hover:bg-white/20"
            >
              Sair do modo gravação
            </button>
          )}

          {!videoUrl ? (
            <div className="flex flex-col items-center gap-2 text-center text-muted-foreground">
              <Video className="h-10 w-10 opacity-30" />
              <p className="text-sm">Faça upload de um vídeo para começar</p>
            </div>
          ) : (
            <div
              id="tiktok-stage"
              className="relative aspect-[9/16] h-full max-h-full overflow-hidden bg-black shadow-2xl"
              style={{ maxWidth: "min(100%, calc((100vh - 8rem) * 9/16))" }}
            >
              {/* Top: video */}
              <div className="absolute inset-x-0 top-0 h-1/2 bg-black">
                <video
                  ref={videoRef}
                  src={videoUrl}
                  className="h-full w-full object-cover"
                  onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                  onPlay={() => setPlaying(true)}
                  onPause={() => setPlaying(false)}
                  onEnded={() => setPlaying(false)}
                  playsInline
                />
              </div>

              {/* Bottom: WhatsApp mockup */}
              <div className="absolute inset-x-0 bottom-0 flex h-1/2 items-center justify-center bg-gradient-to-b from-zinc-900 to-zinc-950 p-3">
                <WhatsAppMockup
                  contactName={contactName}
                  items={items}
                  scrollKey={scrollKey}
                />
              </div>

              {/* Analysis progress overlay — step by step */}
              {analyzing && stages.length > 0 && (
                <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm">
                  <div className="w-[88%] max-w-[300px] space-y-4 rounded-2xl border border-white/10 bg-zinc-900/95 p-5 shadow-2xl">
                    <div className="flex items-center gap-2">
                      <Sparkles className="h-4 w-4 text-emerald-400" />
                      <p className="text-sm font-semibold text-white">Preparando seu chat</p>
                    </div>
                    <ul className="space-y-2.5">
                      {stages.map((s) => (
                        <li key={s.key} className="flex items-start gap-2.5">
                          <div className="mt-0.5 shrink-0">
                            {s.status === "done" && (
                              <div className="flex h-5 w-5 items-center justify-center rounded-full bg-emerald-600">
                                <Check className="h-3 w-3 text-white" />
                              </div>
                            )}
                            {s.status === "active" && (
                              <div className="flex h-5 w-5 items-center justify-center">
                                <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
                              </div>
                            )}
                            {s.status === "pending" && (
                              <div className="flex h-5 w-5 items-center justify-center">
                                <CircleDashed className="h-4 w-4 text-white/30" />
                              </div>
                            )}
                          </div>
                          <div className="flex-1">
                            <p
                              className={`text-xs font-medium ${
                                s.status === "active"
                                  ? "text-white"
                                  : s.status === "done"
                                  ? "text-white/80"
                                  : "text-white/40"
                              }`}
                            >
                              {s.label}
                            </p>
                            {s.detail && (
                              <p className="mt-0.5 line-clamp-2 text-[10px] text-white/40">{s.detail}</p>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                    <div className="flex items-center gap-1.5 border-t border-white/10 pt-3 text-[10px] text-white/40">
                      <FileAudio className="h-3 w-3" />
                      Whisper → segmentação → tutor (mesma lógica do WhatsApp)
                    </div>
                  </div>
                </div>
              )}

              {/* Overlay controls (hidden in recording mode) */}
              {!recordingMode && (
                <div className="absolute bottom-3 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full bg-black/60 px-3 py-2 backdrop-blur">
                  <button
                    type="button"
                    onClick={togglePlay}
                    disabled={analyzing || !analysis}
                    className="flex h-9 w-9 items-center justify-center rounded-full bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed"
                    title={analyzing ? "Aguarde o processamento" : !analysis ? "Aguardando análise" : playing ? "Pausar" : "Tocar"}
                  >
                    {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                  </button>
                  <button
                    type="button"
                    onClick={resetTimeline}
                    className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                    title="Reiniciar"
                  >
                    <RotateCcw className="h-4 w-4" />
                  </button>
                  <span className="px-2 font-mono text-[11px] text-white">
                    {currentTime.toFixed(1)}s
                    {analysis && ` / ${analysis.duration.toFixed(1)}s`}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
