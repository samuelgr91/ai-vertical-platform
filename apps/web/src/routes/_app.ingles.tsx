import { createFileRoute } from "@tanstack/react-router";
import { useState, useRef, useEffect } from "react";
import {
  Battery,
  Bell,
  BookOpen,
  Camera,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Captions,
  Download,
  GraduationCap,
  LayoutGrid,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  MoreVertical,
  Move,
  Palette,
  Paperclip,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  Signal,
  Smile,
  Sparkles,
  User,
  Video,
  Wifi,
} from "lucide-react";
import { PageHeader } from "@/components/shared/PageHeader";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/services/api";

export const Route = createFileRoute("/_app/ingles")({
  head: () => ({ meta: [{ title: "Tutor de Inglês — AI Vertical Platform" }] }),
  component: InglesPage,
});

// ── Types ──────────────────────────────────────────────────────────────────────

interface StudentProfile {
  id: string;
  cefrLevel: string;
  learningGoals: string[];
  weaknesses: string[];
  sessionsCount: number;
  totalMinutes: number;
}

interface Contact {
  id: string;
  name: string;
  phone?: string | null;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  toolsUsed?: string[];
  audio?: { url: string; duration: number };
}

interface TutorRunResponse {
  reply: string;
  tool_calls: { tool_name: string }[];
}

// ── CEFR badge colours ─────────────────────────────────────────────────────────

const CEFR_COLOUR: Record<string, string> = {
  A1: "bg-slate-100 text-slate-700 border-slate-300",
  A2: "bg-blue-100 text-blue-700 border-blue-300",
  B1: "bg-emerald-100 text-emerald-700 border-emerald-300",
  B2: "bg-teal-100 text-teal-700 border-teal-300",
  C1: "bg-violet-100 text-violet-700 border-violet-300",
  C2: "bg-amber-100 text-amber-700 border-amber-300",
};

const AI_URL = import.meta.env.VITE_AI_SERVICE_URL ?? "http://localhost:8000";

// ── Contact picker ─────────────────────────────────────────────────────────────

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
        placeholder="Buscar aluno por nome ou telefone..."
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

// ── Profile card ───────────────────────────────────────────────────────────────

function ProfileCard({ profile }: { profile: StudentProfile }) {
  const colour = CEFR_COLOUR[profile.cefrLevel] ?? "bg-muted text-muted-foreground border-border";
  return (
    <div className="rounded-xl border border-border/60 bg-card p-4 shadow-sm space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Perfil do aluno</span>
        <span className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${colour}`}>
          {profile.cefrLevel}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-lg bg-muted/40 p-2 text-center">
          <p className="text-lg font-bold">{profile.sessionsCount}</p>
          <p className="text-[10px] text-muted-foreground uppercase tracking-wide">Sessões</p>
        </div>
        <div className="rounded-lg bg-muted/40 p-2 text-center">
          <p className="text-lg font-bold">{profile.totalMinutes}</p>
          <p className="text-[10px] text-muted-foreground uppercase tracking-wide">Minutos</p>
        </div>
      </div>
      {profile.learningGoals.length > 0 && (
        <div>
          <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Objetivos</p>
          <div className="flex flex-wrap gap-1">
            {profile.learningGoals.map((g) => (
              <span key={g} className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400">{g}</span>
            ))}
          </div>
        </div>
      )}
      {profile.weaknesses.length > 0 && (
        <div>
          <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Pontos a melhorar</p>
          <div className="flex flex-wrap gap-1">
            {profile.weaknesses.map((w) => (
              <span key={w} className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] text-amber-700 dark:bg-amber-900/30 dark:text-amber-400">{w}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Video → audio extractor ───────────────────────────────────────────────────

function VideoAudioExtractor() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioName, setAudioName] = useState("audio");
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [stopAt, setStopAt] = useState<number | null>(null);
  const [segments, setSegments] = useState<{ start: number; end: number }[]>([]);
  const [chunkSec, setChunkSec] = useState(10);
  const [downloadingIdx, setDownloadingIdx] = useState<number | null>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    const onTime = () => {
      setCurrent(a.currentTime);
      if (stopAt !== null && a.currentTime >= stopAt) {
        a.pause();
        setPlaying(false);
        setStopAt(null);
      }
    };
    const onMeta = () => { if (isFinite(a.duration) && a.duration > 0) setDuration(a.duration); };
    const onEnd = () => { setPlaying(false); setStopAt(null); };
    a.addEventListener("timeupdate", onTime);
    a.addEventListener("loadedmetadata", onMeta);
    a.addEventListener("ended", onEnd);
    return () => {
      a.removeEventListener("timeupdate", onTime);
      a.removeEventListener("loadedmetadata", onMeta);
      a.removeEventListener("ended", onEnd);
    };
  }, [stopAt, audioUrl]);

  const fmt = (s: number) => {
    if (!isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, "0")}`;
  };

  const onPick = async (file: File) => {
    setBusy(true);
    setError(null);
    setSegments([]);
    setStopAt(null);
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    setAudioUrl(null);
    setAudioBlob(null);
    setCurrent(0);
    setPlaying(false);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`${AI_URL}/tutor/studio/extract-audio`, {
        method: "POST",
        body: fd,
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new Error(txt.slice(0, 120) || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const name = (file.name.replace(/\.[^.]+$/, "") || "audio").trim();
      setAudioBlob(blob);
      setAudioUrl(URL.createObjectURL(blob));
      setAudioName(name);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao extrair áudio");
    } finally {
      setBusy(false);
    }
  };

  const togglePlay = () => {
    const a = audioRef.current;
    if (!a) return;
    if (playing) { a.pause(); setPlaying(false); setStopAt(null); }
    else { void a.play(); setPlaying(true); }
  };

  const playSegment = (start: number, end: number) => {
    const a = audioRef.current;
    if (!a) return;
    a.currentTime = start;
    setStopAt(end);
    void a.play();
    setPlaying(true);
  };

  const seek = (t: number) => {
    const a = audioRef.current;
    if (!a) return;
    const v = Math.max(0, Math.min(duration, t));
    a.currentTime = v;
    setCurrent(v);
    setStopAt(null);
  };

  const autoSplit = () => {
    if (chunkSec <= 0 || duration <= 0) return;
    const out: { start: number; end: number }[] = [];
    for (let s = 0; s < duration; s += chunkSec) {
      out.push({ start: s, end: Math.min(duration, s + chunkSec) });
    }
    setSegments(out);
  };

  const splitHere = () => {
    if (current <= 0 || current >= duration) return;
    const boundaries = new Set<number>([0, duration, current]);
    segments.forEach((s) => { boundaries.add(s.start); boundaries.add(s.end); });
    const sorted = Array.from(boundaries).sort((a, b) => a - b);
    const out: { start: number; end: number }[] = [];
    for (let i = 0; i < sorted.length - 1; i++) {
      out.push({ start: sorted[i], end: sorted[i + 1] });
    }
    setSegments(out);
  };

  const clearSegments = () => setSegments([]);

  const triggerDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const downloadFull = () => {
    if (!audioBlob) return;
    triggerDownload(audioBlob, `${audioName}.mp3`);
  };

  const downloadSegment = async (seg: { start: number; end: number }, idx: number) => {
    if (!audioBlob) return;
    setDownloadingIdx(idx);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", audioBlob, `${audioName}.mp3`);
      fd.append("start", String(seg.start));
      fd.append("end", String(seg.end));
      const res = await fetch(`${AI_URL}/tutor/studio/slice-audio`, { method: "POST", body: fd });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const s = Math.floor(seg.start).toString().padStart(4, "0");
      const e = Math.floor(seg.end).toString().padStart(4, "0");
      triggerDownload(blob, `${audioName}_${s}-${e}.mp3`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao cortar");
    } finally {
      setDownloadingIdx(null);
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-border/60 bg-card p-3 shadow-sm">
      <div className="flex items-center gap-1.5">
        <Video className="h-3.5 w-3.5 text-emerald-600" />
        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Extrair áudio de vídeo
        </p>
      </div>

      <button
        type="button"
        onClick={() => fileRef.current?.click()}
        disabled={busy}
        className="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
      >
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Video className="h-3.5 w-3.5" />}
        {busy ? "Extraindo..." : audioUrl ? "Trocar vídeo" : "Selecionar vídeo"}
      </button>
      <input
        ref={fileRef}
        type="file"
        accept="video/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void onPick(f);
          e.target.value = "";
        }}
      />

      {error && <p className="text-[10px] text-rose-500">{error}</p>}

      {!audioUrl && !error && !busy && (
        <p className="text-[10px] text-muted-foreground">
          Gera um MP3 mono 16kHz e permite dividir em partes.
        </p>
      )}

      {audioUrl && (
        <>
          <audio ref={audioRef} src={audioUrl} preload="metadata" />

          {/* Player */}
          <div className="space-y-1.5 rounded-lg border border-border/40 bg-muted/30 p-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={togglePlay}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-white hover:bg-emerald-700"
                title={playing ? "Pausar" : "Tocar"}
              >
                {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5 translate-x-[1px]" />}
              </button>
              <input
                type="range"
                min={0}
                max={duration || 0}
                step={0.1}
                value={current}
                onChange={(e) => seek(Number(e.target.value))}
                className="h-1 flex-1 accent-emerald-600"
              />
            </div>
            <div className="flex items-center justify-between text-[10px] tabular-nums text-muted-foreground">
              <span>{fmt(current)} / {fmt(duration)}</span>
              <button
                type="button"
                onClick={downloadFull}
                className="flex items-center gap-1 font-medium text-emerald-600 hover:text-emerald-700"
                title="Baixar áudio completo"
              >
                <Download className="h-3 w-3" />
                completo
              </button>
            </div>
          </div>

          {/* Split controls */}
          <div className="space-y-1.5 rounded-lg border border-border/40 p-2">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Dividir em partes
            </p>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] text-muted-foreground">A cada</span>
              <input
                type="number"
                min={1}
                max={600}
                value={chunkSec}
                onChange={(e) => setChunkSec(Math.max(1, Math.min(600, Number(e.target.value) || 1)))}
                className="w-12 rounded border border-border bg-background px-1.5 py-0.5 text-[11px] outline-none focus:ring-1 focus:ring-emerald-600"
              />
              <span className="text-[10px] text-muted-foreground">segundos</span>
              <button
                type="button"
                onClick={autoSplit}
                className="ml-auto rounded bg-emerald-600 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-emerald-700"
              >
                Aplicar
              </button>
            </div>
            <div className="flex gap-1">
              <button
                type="button"
                onClick={splitHere}
                disabled={current <= 0 || current >= duration}
                className="flex flex-1 items-center justify-center gap-1 rounded border border-border bg-background px-2 py-1 text-[10px] hover:bg-muted disabled:opacity-50"
                title="Adicionar corte na posição atual"
              >
                <Plus className="h-2.5 w-2.5" />
                Cortar em {fmt(current)}
              </button>
              {segments.length > 0 && (
                <button
                  type="button"
                  onClick={clearSegments}
                  className="rounded border border-border bg-background px-2 py-1 text-[10px] hover:bg-muted"
                >
                  Limpar
                </button>
              )}
            </div>
          </div>

          {/* Segment list */}
          {segments.length > 0 && (
            <div className="space-y-1">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Partes ({segments.length})
              </p>
              <div className="max-h-48 space-y-0.5 overflow-y-auto pr-1">
                {segments.map((seg, i) => {
                  const isCurrent = current >= seg.start && current < seg.end;
                  return (
                    <div
                      key={i}
                      className={`flex items-center gap-1 rounded border px-1.5 py-1 ${
                        isCurrent ? "border-emerald-500/60 bg-emerald-500/10" : "border-border/40 bg-muted/20"
                      }`}
                    >
                      <span className="w-4 shrink-0 text-center text-[10px] font-bold text-muted-foreground">
                        {i + 1}
                      </span>
                      <span className="flex-1 truncate text-[10px] tabular-nums">
                        {fmt(seg.start)}–{fmt(seg.end)}
                        <span className="ml-1 text-muted-foreground/70">
                          ({(seg.end - seg.start).toFixed(1)}s)
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => playSegment(seg.start, seg.end)}
                        className="flex h-5 w-5 items-center justify-center rounded text-emerald-600 hover:bg-emerald-500/10"
                        title="Tocar parte"
                      >
                        <Play className="h-2.5 w-2.5 translate-x-[0.5px]" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void downloadSegment(seg, i)}
                        disabled={downloadingIdx === i}
                        className="flex h-5 w-5 items-center justify-center rounded text-emerald-600 hover:bg-emerald-500/10 disabled:opacity-50"
                        title="Baixar parte"
                      >
                        {downloadingIdx === i ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : (
                          <Download className="h-2.5 w-2.5" />
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ── WhatsApp utilities ────────────────────────────────────────────────────────

function nowHHMM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// Subtle WhatsApp doodle wallpaper (low-opacity SVG repeating)
const WA_WALLPAPER =
  "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='90' height='90' viewBox='0 0 90 90'><g fill='none' stroke='%23ffffff' stroke-opacity='0.04' stroke-width='1.2'><circle cx='12' cy='15' r='3'/><path d='M30 25 q4 -4 8 0 q4 4 8 0'/><circle cx='60' cy='12' r='2'/><path d='M70 35 l4 4 l-4 4'/><circle cx='15' cy='55' r='4' stroke-opacity='0.05'/><path d='M40 65 q3 3 6 0'/><path d='M55 75 l3 3 l3 -3'/><circle cx='78' cy='65' r='3'/></g></svg>\")";

// ── WhatsApp audio bubble ─────────────────────────────────────────────────────

function formatTime(s: number) {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, "0")}`;
}

function WaAudioBubble({ url, duration, isUser }: { url: string; duration: number; isUser: boolean }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [realDuration, setRealDuration] = useState(duration);

  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    const onTime = () => setCurrent(a.currentTime);
    const onEnd = () => { setPlaying(false); setCurrent(0); };
    const onMeta = () => { if (isFinite(a.duration) && a.duration > 0) setRealDuration(a.duration); };
    a.addEventListener("timeupdate", onTime);
    a.addEventListener("ended", onEnd);
    a.addEventListener("loadedmetadata", onMeta);
    return () => {
      a.removeEventListener("timeupdate", onTime);
      a.removeEventListener("ended", onEnd);
      a.removeEventListener("loadedmetadata", onMeta);
    };
  }, []);

  const toggle = () => {
    const a = audioRef.current;
    if (!a) return;
    if (playing) { a.pause(); setPlaying(false); }
    else { void a.play(); setPlaying(true); }
  };

  const total = realDuration || duration || 0;
  const progress = total > 0 ? Math.min(1, current / total) : 0;
  const display = playing ? Math.max(0, total - current) : total;

  const bars = Array.from({ length: 30 }, (_, i) => 4 + (Math.sin(i * 0.95) * 0.5 + 0.5) * 12);

  return (
    <div className="flex min-w-[200px] items-center gap-2">
      <audio ref={audioRef} src={url} preload="metadata" />
      <button
        type="button"
        onClick={toggle}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
      >
        {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5 translate-x-[1px]" />}
      </button>
      <div className="flex flex-1 items-center gap-[2px]">
        {bars.map((h, i) => {
          const filled = i / bars.length < progress;
          return (
            <span
              key={i}
              className="w-[2px] rounded-full"
              style={{
                height: `${h}px`,
                backgroundColor: filled
                  ? (isUser ? "rgba(255,255,255,0.95)" : "rgba(52,211,153,0.95)")
                  : "rgba(255,255,255,0.35)",
              }}
            />
          );
        })}
      </div>
      <span className="shrink-0 text-[10px] tabular-nums text-white/55">
        {formatTime(display)}
      </span>
    </div>
  );
}

// ── WhatsApp chat bubble ─────────────────────────────────────────────────────

function ChatBubble({ msg, time }: { msg: ChatMessage; time: string }) {
  const [showTools, setShowTools] = useState(false);
  const isUser = msg.role === "user";

  return (
    <div className={`flex animate-in fade-in slide-in-from-bottom-2 duration-300 ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[80%] whitespace-pre-wrap break-words rounded-2xl px-2.5 py-1.5 text-[13.5px] leading-snug shadow-sm ${
          isUser
            ? "rounded-tr-sm bg-[#005c4b] text-white"
            : "rounded-tl-sm bg-[#202c33] text-white"
        }`}
      >
        {msg.audio ? (
          <WaAudioBubble url={msg.audio.url} duration={msg.audio.duration} isUser={isUser} />
        ) : (
          <div>{msg.content}</div>
        )}
        <div className={`mt-0.5 flex items-center justify-end gap-1 text-[10px] ${isUser ? "text-white/60" : "text-white/40"}`}>
          <span>{time}</span>
          {isUser && <CheckCheck className="h-3 w-3 text-sky-400" />}
        </div>
        {!isUser && msg.toolsUsed && msg.toolsUsed.length > 0 && (
          <div className="-mx-0.5 mt-1 border-t border-white/10 pt-1">
            <button
              type="button"
              onClick={() => setShowTools((v) => !v)}
              className="flex items-center gap-1 text-[10px] text-emerald-300/80 hover:text-emerald-200"
            >
              <Sparkles className="h-2.5 w-2.5" />
              {msg.toolsUsed.length} tool{msg.toolsUsed.length > 1 ? "s" : ""}
              {showTools ? <ChevronUp className="h-2.5 w-2.5" /> : <ChevronDown className="h-2.5 w-2.5" />}
            </button>
            {showTools && (
              <div className="mt-1 flex flex-wrap gap-1">
                {msg.toolsUsed.map((t) => (
                  <span key={t} className="rounded-full bg-emerald-900/40 px-1.5 py-0.5 font-mono text-[9px] text-emerald-200">
                    {t}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Full-bleed chat (TikTok bottom-half preset) ───────────────────────────────

interface FullBleedChatProps {
  width: number;
  messages: ChatMessage[];
  sending: boolean;
  input: string;
  setInput: (v: string) => void;
  send: () => Promise<void> | void;
  contact: Contact | null;
  profile: StudentProfile | null;
  isListening: boolean;
  toggleMic: () => void;
  hasSpeech: boolean;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  sendAudio: (f: File) => Promise<void> | void;
  bottomRef: React.RefObject<HTMLDivElement | null>;
  chatScrolling: boolean;
  handleChatScroll: () => void;
}

function FullBleedChat(props: FullBleedChatProps) {
  const {
    width, messages, sending, input, setInput, send, contact, profile,
    isListening, toggleMic, hasSpeech, fileInputRef, sendAudio,
    bottomRef, chatScrolling, handleChatScroll,
  } = props;

  return (
    <div
      className="relative shrink-0"
      style={{ width: `${width}px`, aspectRatio: "9 / 8" }}
    >
      {/* Glow halo behind the card */}
      <div
        aria-hidden
        className="pointer-events-none absolute -inset-4 rounded-[28px] bg-emerald-500/10 blur-2xl"
      />

      {/* Glass chat card */}
      <div className="relative flex h-full w-full flex-col overflow-hidden rounded-3xl border border-white/10 bg-gradient-to-br from-[#0f1a18] via-[#0b141a] to-[#0a0f12] shadow-[0_25px_60px_rgba(0,0,0,0.55),inset_0_1px_0_rgba(255,255,255,0.06)]">
        {/* Header */}
        <div className="relative flex items-center gap-3 border-b border-white/[0.07] bg-white/[0.02] px-4 py-3 backdrop-blur">
          <div className="relative">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-emerald-400 via-emerald-500 to-teal-700 shadow-[0_0_20px_rgba(16,185,129,0.35)]">
              <GraduationCap className="h-5 w-5 text-white" />
            </div>
            <span
              className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-[#0b141a] ${
                sending ? "animate-pulse bg-emerald-400" : "bg-emerald-400"
              }`}
            />
          </div>
          <div className="flex flex-1 flex-col">
            <span className="text-base font-bold leading-tight text-white">
              Tutor de Inglês
            </span>
            <span className="text-[11px] font-medium text-emerald-300/80">
              {sending ? "digitando..." : "online · responde em segundos"}
            </span>
          </div>
          {profile && (
            <span className="rounded-full bg-emerald-500/15 px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-emerald-300 ring-1 ring-emerald-400/30">
              {profile.cefrLevel}
            </span>
          )}
        </div>

        {/* Messages */}
        <div
          onScroll={handleChatScroll}
          className={`wa-chat-scroll relative flex-1 space-y-2 overflow-y-auto px-4 py-4 ${chatScrolling ? "is-scrolling" : ""}`}
          style={{
            backgroundImage:
              "radial-gradient(circle at 20% 0%, rgba(16,185,129,0.06), transparent 55%), radial-gradient(circle at 80% 100%, rgba(20,184,166,0.05), transparent 55%)",
          }}
        >
          {messages.length === 0 && !sending && (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-emerald-900/40 ring-1 ring-emerald-500/30">
                <GraduationCap className="h-8 w-8 text-emerald-400" />
              </div>
              <div>
                <p className="text-base font-bold text-white">Pergunte qualquer coisa em inglês</p>
                <p className="mt-1 text-xs text-white/55">
                  {contact ? "Envie texto ou áudio e veja a explicação aqui" : "Selecione um aluno para começar"}
                </p>
              </div>
            </div>
          )}

          {messages.map((msg, i) => (
            <ChatBubble key={i} msg={msg} time={nowHHMM()} />
          ))}

          {sending && (
            <div className="flex animate-in fade-in slide-in-from-bottom-2 duration-300 justify-start">
              <div className="rounded-2xl rounded-tl-sm bg-white/[0.06] px-3 py-2 ring-1 ring-white/[0.07]">
                <div className="flex gap-1">
                  {[0, 1, 2].map((i) => (
                    <span
                      key={i}
                      className="h-1.5 w-1.5 animate-bounce rounded-full bg-emerald-300/80"
                      style={{ animationDelay: `${i * 150}ms` }}
                    />
                  ))}
                </div>
              </div>
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        {/* Glass input bar */}
        <div className="border-t border-white/[0.07] bg-black/30 p-3 backdrop-blur">
          <div className="flex items-center gap-2 rounded-2xl bg-white/[0.06] px-3 py-2 ring-1 ring-white/10 transition-shadow focus-within:ring-emerald-400/40 focus-within:shadow-[0_0_0_3px_rgba(16,185,129,0.08)]">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={!contact || sending}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/60 hover:bg-white/10 hover:text-white disabled:opacity-40"
              title="Anexar áudio"
            >
              <Paperclip className="h-4 w-4 -rotate-45" />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void sendAudio(f);
                e.target.value = "";
              }}
            />
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
              }}
              placeholder={contact ? "Digite sua mensagem..." : "Selecione um aluno primeiro"}
              rows={1}
              disabled={!contact || sending}
              className="max-h-[120px] min-h-[22px] flex-1 resize-none bg-transparent text-sm text-white outline-none placeholder:text-white/40 disabled:cursor-not-allowed"
            />
            {input.trim() ? (
              <button
                type="button"
                onClick={() => void send()}
                disabled={!contact || sending}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-emerald-400 to-emerald-600 text-white shadow-[0_4px_12px_rgba(16,185,129,0.4)] transition hover:scale-105 hover:from-emerald-300 disabled:opacity-50"
                title="Enviar"
              >
                {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              </button>
            ) : (
              <button
                type="button"
                onClick={toggleMic}
                disabled={!contact || sending || !hasSpeech}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white shadow-[0_4px_12px_rgba(16,185,129,0.4)] transition hover:scale-105 disabled:opacity-50 ${
                  isListening
                    ? "animate-pulse bg-rose-500"
                    : "bg-gradient-to-br from-emerald-400 to-emerald-600 hover:from-emerald-300"
                }`}
                title={isListening ? "Parar gravação" : "Ditar em inglês"}
              >
                {isListening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ── TikTok Studio (video → transcribe → per-segment tutor → synced preview) ──

interface StudioSegment {
  index: number;
  start: number;
  end: number;
  text: string;
  bot_reply: string;
}

function TikTokStudio({
  contact,
  profile,
  tenantId,
}: {
  contact: Contact | null;
  profile: StudentProfile | null;
  tenantId: string;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoLabel, setVideoLabel] = useState<string>("");
  const [source, setSource] = useState<"file" | "youtube">("file");
  const [youtubeUrl, setYoutubeUrl] = useState("");
  const [targetSeg, setTargetSeg] = useState(6);
  const [maxTokens, setMaxTokens] = useState(90);
  const [trimStart, setTrimStart] = useState("");
  const [trimEnd, setTrimEnd] = useState("");
  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState<string>("");
  const [progressDetail, setProgressDetail] = useState<string>("");
  const [segments, setSegments] = useState<StudioSegment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [setupExpanded, setSetupExpanded] = useState(true);
  const [previewMode, setPreviewMode] = useState<"split" | "overlay">("split");
  const [overlayPos, setOverlayPos] = useState<{ x: number; y: number }>({ x: 50, y: 70 });
  const [overlayTint, setOverlayTint] = useState("#0a0a0a");
  const [overlayText, setOverlayText] = useState("#ffffff");
  const [overlayOpacity, setOverlayOpacity] = useState(28);
  const [overlayCustomize, setOverlayCustomize] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordProgress, setRecordProgress] = useState("");
  const recordCancelRef = useRef<(() => void) | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<{ kind: "ok" | "err"; msg: string } | null>(null);
  // Subtitles (spoken English) — independent block
  const [showSubtitles, setShowSubtitles] = useState(true);
  const [subtitlePos, setSubtitlePos] = useState<{ x: number; y: number }>({ x: 50, y: 90 });
  const [subtitleTint, setSubtitleTint] = useState("#000000");
  const [subtitleText, setSubtitleText] = useState("#ffffff");
  const [subtitleOpacity, setSubtitleOpacity] = useState(45);
  const overlayHostRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{ dx: number; dy: number } | null>(null);
  const subtitleDragRef = useRef<{ dx: number; dy: number } | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoCleanupRef = useRef<(() => void) | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const [chatScrolling, setChatScrolling] = useState(false);
  const scrollHideTimer = useRef<number | null>(null);

  // Cleanup video URL on unmount or new file (only revoke blob: URLs)
  useEffect(() => {
    return () => {
      if (videoUrl && videoUrl.startsWith("blob:")) URL.revokeObjectURL(videoUrl);
    };
  }, [videoUrl]);

  const hasResult = segments.length > 0 || processing;
  const visibleSegments = segments.filter((s) => s.start <= currentTime + 0.05);

  // Esc exits fullscreen
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setFullscreen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  // Callback ref: attach time/play listeners every time the <video> element mounts.
  // Using a callback ref (not useEffect) guarantees re-attachment when switching
  // between split/overlay previews — both branches share videoRef.
  const setVideoEl = (v: HTMLVideoElement | null) => {
    if (videoCleanupRef.current) {
      videoCleanupRef.current();
      videoCleanupRef.current = null;
    }
    videoRef.current = v;
    if (!v) return;
    const onTime = () => setCurrentTime(v.currentTime);
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnd = () => setPlaying(false);
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    v.addEventListener("ended", onEnd);
    // Sync state to actual element state in case events fired before attach
    setPlaying(!v.paused);
    setCurrentTime(v.currentTime);
    videoCleanupRef.current = () => {
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("ended", onEnd);
    };
  };

  // Auto-scroll chat as new segments reveal
  useEffect(() => {
    const c = chatScrollRef.current;
    if (c) c.scrollTop = c.scrollHeight;
  }, [visibleSegments.length]);

  const handleChatScroll = () => {
    setChatScrolling(true);
    if (scrollHideTimer.current) window.clearTimeout(scrollHideTimer.current);
    scrollHideTimer.current = window.setTimeout(() => setChatScrolling(false), 700);
  };

  const revokeIfBlob = (url: string | null) => {
    if (url && url.startsWith("blob:")) URL.revokeObjectURL(url);
  };

  const onPick = (f: File) => {
    revokeIfBlob(videoUrl);
    setSource("file");
    setFile(f);
    setVideoUrl(URL.createObjectURL(f));
    setVideoLabel(f.name);
    setSegments([]);
    setProgress("");
    setProgressDetail("");
    setError(null);
    setCurrentTime(0);
    setSetupExpanded(true);
  };

  const reset = () => {
    revokeIfBlob(videoUrl);
    setFile(null);
    setVideoUrl(null);
    setVideoLabel("");
    setYoutubeUrl("");
    setSource("file");
    setSegments([]);
    setProgress("");
    setProgressDetail("");
    setError(null);
    setCurrentTime(0);
    setSetupExpanded(true);
    setTrimStart("");
    setTrimEnd("");
  };

  const consumeStream = async (res: Response) => {
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => "");
      throw new Error(txt.slice(0, 200) || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let evt: { stage: string; [k: string]: unknown };
        try { evt = JSON.parse(line); }
        catch { continue; }
        handleEvent(evt);
      }
    }
  };

  const process = async () => {
    if (!file || !contact) return;
    setProcessing(true);
    setSegments([]);
    setError(null);
    setProgress("Enviando vídeo...");
    setProgressDetail("");

    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("contact_id", contact.id);
      fd.append("tenant_id", tenantId || "");
      fd.append("target_seg_seconds", String(targetSeg));
      fd.append("max_reply_tokens", String(maxTokens));
      fd.append("start_seconds", String(trimValid ? trimStartSec : 0));
      fd.append("end_seconds", String(trimValid ? trimEndSec : -1));

      const res = await fetch(`${AI_URL}/tutor/studio/analyze-video`, {
        method: "POST",
        body: fd,
      });
      await consumeStream(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro desconhecido");
    } finally {
      setProcessing(false);
    }
  };

  const processYoutube = async () => {
    if (!contact || !youtubeUrl.trim()) return;
    const url = youtubeUrl.trim();
    if (!/(youtube\.com|youtu\.be)/i.test(url)) {
      setError("Cole uma URL válida do YouTube");
      return;
    }
    revokeIfBlob(videoUrl);
    setVideoUrl(null);
    setFile(null);
    setSource("youtube");
    setVideoLabel(url);
    setProcessing(true);
    setSegments([]);
    setError(null);
    setProgress("Conectando ao YouTube...");
    setProgressDetail("");
    setCurrentTime(0);

    try {
      const res = await fetch(`${AI_URL}/tutor/studio/analyze-youtube`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url,
          contact_id: contact.id,
          tenant_id: tenantId || "",
          target_seg_seconds: targetSeg,
          max_reply_tokens: maxTokens,
          start_seconds: trimValid ? trimStartSec : 0,
          end_seconds: trimValid ? trimEndSec : -1,
        }),
      });
      await consumeStream(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro desconhecido");
    } finally {
      setProcessing(false);
    }
  };

  const handleEvent = (evt: { stage: string; [k: string]: unknown }) => {
    switch (evt.stage) {
      case "downloading":
        setProgress("Baixando vídeo do YouTube...");
        setProgressDetail(String(evt.message || ""));
        break;
      case "video_ready":
        setProgress("Vídeo pronto");
        setProgressDetail(`${Math.round(Number(evt.bytes) / 1024)} KB`);
        setVideoUrl(`${AI_URL}${String(evt.video_url || "")}`);
        if (evt.title) setVideoLabel(String(evt.title));
        break;
      case "uploaded":
        setProgress("Vídeo recebido");
        setProgressDetail(`${Math.round(Number(evt.bytes) / 1024)} KB`);
        break;
      case "extracting_audio":
        setProgress("Extraindo áudio do vídeo...");
        break;
      case "audio_ready":
        setProgress("Áudio pronto");
        setProgressDetail(`${Math.round(Number(evt.bytes) / 1024)} KB`);
        break;
      case "transcribing":
        setProgress("Transcrevendo com Whisper...");
        break;
      case "transcribed":
        setProgress("Transcrição concluída");
        setProgressDetail(`${evt.duration ? Math.round(Number(evt.duration)) : "?"}s · ${evt.raw_segment_count} blocos`);
        break;
      case "segmenting":
        setProgress("Segmentando em frases...");
        break;
      case "segments":
        setProgress(`${evt.count} segmentos`);
        setProgressDetail("Iniciando análise do tutor...");
        break;
      case "tutor_start":
        setProgress(`Tutor analisando segmento ${Number(evt.index) + 1}/${evt.total}`);
        setProgressDetail(String(evt.text || "").slice(0, 80));
        break;
      case "tutor_done":
        if (evt.segment && typeof evt.segment === "object") {
          const s = evt.segment as StudioSegment;
          setSegments((prev) => [...prev, s]);
        }
        break;
      case "done":
        setProgress("Pronto! Aperte play no vídeo.");
        setProgressDetail("");
        setSetupExpanded(false);
        break;
      case "error":
        setError(String(evt.message || "Erro no servidor"));
        break;
    }
  };

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (playing) v.pause();
    else void v.play();
  };

  const fmt = (s: number) => {
    if (!isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, "0")}`;
  };

  // Parse "mm:ss", "m:ss", "ss", or empty → seconds (NaN if invalid, 0 if empty)
  const parseTime = (raw: string): number => {
    const s = raw.trim();
    if (!s) return 0;
    if (/^\d+$/.test(s)) return Number(s);
    const m = s.match(/^(\d+):(\d{1,2})$/);
    if (!m) return NaN;
    return Number(m[1]) * 60 + Number(m[2]);
  };

  const trimStartSec = parseTime(trimStart);
  const trimEndSec = parseTime(trimEnd);
  const trimValid = !isNaN(trimStartSec) && !isNaN(trimEndSec) &&
    (trimEndSec === 0 || trimEndSec > trimStartSec);
  const trimSummary = (() => {
    if (!trimValid) return "intervalo inválido";
    const startOk = trimStartSec > 0;
    const endOk = trimEndSec > 0;
    if (!startOk && !endOk) return "processa o vídeo inteiro";
    const startLabel = startOk ? fmt(trimStartSec) : "0:00";
    const endLabel = endOk ? fmt(trimEndSec) : "fim";
    const dur = endOk ? fmt(trimEndSec - trimStartSec) : "";
    return dur ? `processa ${startLabel} → ${endLabel} (${dur})` : `processa ${startLabel} → ${endLabel}`;
  })();

  const videoDuration = videoRef.current?.duration || 0;

  // ── Overlay (notification) mode helpers ──────────────────────────────────
  const hexToRgba = (hex: string, alpha: number): string => {
    const h = hex.replace("#", "").trim();
    if (h.length !== 6) return `rgba(0,0,0,${alpha})`;
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  };

  const overlayBg = hexToRgba(overlayTint, overlayOpacity / 100);
  const subtitleBg = hexToRgba(subtitleTint, subtitleOpacity / 100);
  // Stack: the most recent 2 visible notifications (newest on top)
  const overlayStack = visibleSegments.slice(-2).reverse();
  // Current spoken segment: latest segment whose start has passed, still within its end
  const currentSpoken = (() => {
    const t = currentTime;
    for (let i = segments.length - 1; i >= 0; i--) {
      const s = segments[i];
      if (s.start <= t + 0.05 && s.end + 0.3 >= t) return s;
    }
    return null;
  })();

  // Generic drag handlers: drive `setter` from pointer events, bounded to overlayHostRef.
  const makeDragStart = (ref: React.MutableRefObject<{ dx: number; dy: number } | null>) =>
    (e: React.PointerEvent<HTMLDivElement>) => {
      const host = overlayHostRef.current;
      if (!host) return;
      const card = e.currentTarget;
      card.setPointerCapture(e.pointerId);
      const cardRect = card.getBoundingClientRect();
      ref.current = {
        dx: e.clientX - (cardRect.left + cardRect.width / 2),
        dy: e.clientY - (cardRect.top + cardRect.height / 2),
      };
    };

  const makeDragMove = (
    ref: React.MutableRefObject<{ dx: number; dy: number } | null>,
    setter: (p: { x: number; y: number }) => void,
  ) =>
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = ref.current;
      const host = overlayHostRef.current;
      if (!drag || !host) return;
      const hostRect = host.getBoundingClientRect();
      const cx = e.clientX - drag.dx - hostRect.left;
      const cy = e.clientY - drag.dy - hostRect.top;
      const x = Math.max(8, Math.min(92, (cx / hostRect.width) * 100));
      const y = Math.max(4, Math.min(96, (cy / hostRect.height) * 100));
      setter({ x, y });
    };

  const makeDragEnd = (ref: React.MutableRefObject<{ dx: number; dy: number } | null>) =>
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (ref.current) {
        e.currentTarget.releasePointerCapture(e.pointerId);
        ref.current = null;
      }
    };

  const onOverlayDragStart = makeDragStart(dragStateRef);
  const onOverlayDragMove = makeDragMove(dragStateRef, setOverlayPos);
  const onOverlayDragEnd = makeDragEnd(dragStateRef);

  const onSubtitleDragStart = makeDragStart(subtitleDragRef);
  const onSubtitleDragMove = makeDragMove(subtitleDragRef, setSubtitlePos);
  const onSubtitleDragEnd = makeDragEnd(subtitleDragRef);

  const POSITION_PRESETS: { label: string; x: number; y: number }[] = [
    { label: "TL", x: 18, y: 14 }, { label: "T", x: 50, y: 14 }, { label: "TR", x: 82, y: 14 },
    { label: "L",  x: 18, y: 50 }, { label: "C", x: 50, y: 50 }, { label: "R",  x: 82, y: 50 },
    { label: "BL", x: 18, y: 84 }, { label: "B", x: 50, y: 70 }, { label: "BR", x: 82, y: 84 },
  ];

  const SUBTITLE_PRESETS: { label: string; x: number; y: number }[] = [
    { label: "T", x: 50, y: 10 }, { label: "C", x: 50, y: 50 }, { label: "B", x: 50, y: 90 },
  ];

  // ── Download (canvas + MediaRecorder) ────────────────────────────────────
  const downloadVideo = async () => {
    const video = videoRef.current;
    if (!video || !hasResult || recording) return;
    if (typeof window === "undefined" || typeof MediaRecorder === "undefined") {
      setError("Seu navegador não suporta gravação. Use Chrome ou Edge.");
      return;
    }

    const W = 1080;
    const H = 1920;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    // Try to capture audio from the source <video>
    const canvasStream = canvas.captureStream(60);
    try {
      const vAny = video as HTMLVideoElement & {
        captureStream?: () => MediaStream;
        mozCaptureStream?: () => MediaStream;
      };
      const vStream = vAny.captureStream?.() ?? vAny.mozCaptureStream?.();
      if (vStream) {
        vStream.getAudioTracks().forEach((t) => canvasStream.addTrack(t));
      }
    } catch {
      // Audio capture failed — proceed video-only
    }

    const candidates = [
      "video/webm;codecs=av01,opus",
      "video/webm;codecs=vp9,opus",
      "video/mp4;codecs=avc1.640033,mp4a.40.2",
      "video/webm;codecs=vp8,opus",
      "video/webm",
      "video/mp4",
    ];
    const mime = candidates.find((m) => MediaRecorder.isTypeSupported(m)) || "video/webm";
    const ext = mime.startsWith("video/mp4") ? "mp4" : "webm";

    const chunks: Blob[] = [];
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(canvasStream, {
        mimeType: mime,
        videoBitsPerSecond: 16_000_000,
        audioBitsPerSecond: 192_000,
      });
    } catch (e) {
      setError(`Falha ao iniciar gravação: ${e instanceof Error ? e.message : "desconhecido"}`);
      return;
    }

    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };

    setError(null);
    setRecording(true);
    setRecordProgress("Preparando…");

    // Seek to start
    try {
      video.pause();
      video.currentTime = 0;
      await new Promise<void>((resolve) => {
        const h = () => { video.removeEventListener("seeked", h); resolve(); };
        video.addEventListener("seeked", h);
        // Safety timeout
        setTimeout(() => { video.removeEventListener("seeked", h); resolve(); }, 1500);
      });
    } catch { /* ignore */ }

    let rafId = 0;
    let stopped = false;

    const drawFrame = () => {
      if (stopped || !ctx) return;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, W, H);
      const vw = video.videoWidth || 1;
      const vh = video.videoHeight || 1;
      const scale = Math.max(W / vw, H / vh);
      const dw = vw * scale;
      const dh = vh * scale;
      try {
        ctx.drawImage(video, (W - dw) / 2, (H - dh) / 2, dw, dh);
      } catch {
        // Tainted canvas (CORS) — abort with friendly error
        stopped = true;
        recorder.stop();
        setRecording(false);
        setRecordProgress("");
        setError("Não foi possível gravar este vídeo (restrição de origem). Tente um upload local.");
        return;
      }

      const t = video.currentTime;
      const dur = video.duration || 0;
      if (dur > 0) {
        const pct = Math.min(100, (t / dur) * 100);
        setRecordProgress(`Gravando · ${pct.toFixed(0)}% (${fmt(t)} / ${fmt(dur)})`);
      }

      // Current spoken
      let spoken: StudioSegment | null = null;
      for (let i = segments.length - 1; i >= 0; i--) {
        const s = segments[i];
        if (s.start <= t + 0.05 && s.end + 0.3 >= t) { spoken = s; break; }
      }

      // Notification stack
      const visible = segments.filter((s) => s.start <= t + 0.05);
      const stack = visible.slice(-2).reverse();

      if (stack.length > 0) {
        drawNotificationStack(ctx, W, H, stack, overlayPos, overlayBg, overlayText, fmt);
      }
      if (showSubtitles && spoken) {
        drawCanvasSubtitle(ctx, W, H, spoken.text, subtitlePos, subtitleBg, subtitleText);
      }

      rafId = requestAnimationFrame(drawFrame);
    };

    const finalize = () => {
      stopped = true;
      cancelAnimationFrame(rafId);
      if (recorder.state !== "inactive") {
        recorder.stop();
      }
    };

    recordCancelRef.current = finalize;

    const onEnded = () => {
      video.removeEventListener("ended", onEnded);
      setTimeout(finalize, 200);
    };
    video.addEventListener("ended", onEnded);

    recorder.onstop = () => {
      video.removeEventListener("ended", onEnded);
      recordCancelRef.current = null;
      const blob = new Blob(chunks, { type: mime });
      if (blob.size === 0) {
        setRecording(false);
        setRecordProgress("");
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `tiktok-studio-${Date.now()}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      setRecording(false);
      setRecordProgress("Concluído!");
      setTimeout(() => setRecordProgress(""), 2500);
    };

    recorder.start(500);
    try {
      await video.play();
    } catch (e) {
      finalize();
      setError(`Falha ao reproduzir: ${e instanceof Error ? e.message : "desconhecido"}`);
      return;
    }
    drawFrame();
  };

  const cancelRecording = () => {
    recordCancelRef.current?.();
  };

  const saveProject = async () => {
    if (saving || !segments.length) return;
    setSaving(true);
    setSaveStatus(null);
    const defaultTitle =
      videoLabel || (source === "youtube" ? youtubeUrl : file?.name) || `Studio ${new Date().toLocaleString("pt-BR")}`;
    const title = (window.prompt("Nome do projeto:", defaultTitle) ?? "").trim();
    if (!title) {
      setSaving(false);
      return;
    }
    try {
      const dur = videoRef.current?.duration ?? null;
      await apiFetch("/studio-projects", {
        method: "POST",
        body: {
          title,
          contactId: contact?.id ?? null,
          sourceType: source,
          sourceRef: source === "youtube" ? youtubeUrl : file?.name ?? null,
          videoUrl: videoUrl && !videoUrl.startsWith("blob:") ? videoUrl : null,
          durationSec: dur && Number.isFinite(dur) ? dur : null,
          trimStartSec: trimValid && trimStartSec > 0 ? trimStartSec : null,
          trimEndSec: trimValid && trimEndSec > 0 ? trimEndSec : null,
          segments,
          styleConfig: {
            previewMode,
            overlayPos,
            overlayTint,
            overlayText,
            overlayOpacity,
            showSubtitles,
            subtitlePos,
            subtitleTint,
            subtitleText,
            subtitleOpacity,
          },
          metadata: {
            targetSeg,
            maxTokens,
            profileId: profile?.id ?? null,
            tenantId,
          },
        },
      });
      setSaveStatus({ kind: "ok", msg: "Projeto salvo!" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Falha ao salvar";
      setSaveStatus({ kind: "err", msg });
    } finally {
      setSaving(false);
      setTimeout(() => setSaveStatus(null), 4000);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden">
      {/* ── Empty state: no source picked ─────────────────────────────────── */}
      {!file && !processing && segments.length === 0 && (
        <div className="flex flex-1 items-center justify-center">
          <div className="flex w-full max-w-md flex-col items-center gap-5 rounded-2xl border border-dashed border-border/60 bg-card/40 px-6 py-8 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-to-br from-emerald-400/20 via-emerald-500/15 to-teal-600/10 ring-1 ring-emerald-400/30">
              <Video className="h-7 w-7 text-emerald-400" />
            </div>
            <div className="space-y-1">
              <p className="text-base font-semibold text-foreground">TikTok Studio</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Envie um vídeo ou cole a URL do YouTube — o tutor cria comentários sincronizados frame a frame.
              </p>
            </div>

            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={!contact}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-700 disabled:opacity-50"
              title={!contact ? "Selecione um aluno primeiro" : "Selecionar vídeo"}
            >
              <Video className="h-4 w-4" />
              Selecionar vídeo do computador
            </button>

            <div className="flex w-full items-center gap-2">
              <div className="h-px flex-1 bg-border/60" />
              <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">ou</span>
              <div className="h-px flex-1 bg-border/60" />
            </div>

            <div className="w-full space-y-2">
              <label className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                <Sparkles className="h-3 w-3 text-emerald-400" />
                Cole a URL do YouTube
              </label>
              <div className="flex gap-2">
                <input
                  type="url"
                  value={youtubeUrl}
                  onChange={(e) => setYoutubeUrl(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") void processYoutube(); }}
                  placeholder="https://youtube.com/watch?v=..."
                  disabled={!contact || processing}
                  className="flex-1 rounded-lg border border-border/60 bg-background px-3 py-2 text-xs outline-none focus:border-emerald-500/60 focus:ring-2 focus:ring-emerald-500/20 disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={() => void processYoutube()}
                  disabled={!contact || !youtubeUrl.trim() || processing}
                  className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  Analisar
                </button>
              </div>
            </div>

            {!contact && (
              <p className="text-[11px] text-amber-500">Selecione um aluno no painel esquerdo</p>
            )}
            {error && (
              <p className="text-[11px] text-rose-400">{error}</p>
            )}

            <input
              ref={fileRef}
              type="file"
              accept="video/*"
              className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) onPick(f); e.target.value = ""; }}
            />
          </div>
        </div>
      )}

      {/* ── Compact action bar (visible once a source is in use) ─────────── */}
      {(file || source === "youtube") && (
        <div className="shrink-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/60 bg-card px-3 py-2 shadow-sm">
            {source === "youtube" ? (
              <span className="flex h-4 w-5 shrink-0 items-center justify-center rounded-sm bg-rose-600 text-[8px] font-black text-white">YT</span>
            ) : (
              <Video className="h-4 w-4 shrink-0 text-emerald-400" />
            )}
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground" title={videoLabel}>
              {videoLabel || (file ? file.name : "YouTube")}
            </span>
            {segments.length > 0 && (
              <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-400 ring-1 ring-emerald-400/30">
                {segments.length} respostas
              </span>
            )}
            <button
              type="button"
              onClick={() => setSetupExpanded((v) => !v)}
              className="flex shrink-0 items-center gap-1 rounded-md border border-border/60 bg-background px-2 py-1 text-[11px] font-medium text-muted-foreground transition hover:bg-muted"
              title={setupExpanded ? "Ocultar parâmetros" : "Ajustar parâmetros"}
            >
              {setupExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
              Ajustes
            </button>
            <button
              type="button"
              onClick={() => void (source === "youtube" ? processYoutube() : process())}
              disabled={processing || !contact || !trimValid || (source === "youtube" ? !youtubeUrl.trim() : !file)}
              className="flex shrink-0 items-center gap-1.5 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-50"
            >
              {processing ? <Loader2 className="h-3 w-3 animate-spin" /> : segments.length > 0 ? <RefreshCw className="h-3 w-3" /> : <Sparkles className="h-3 w-3" />}
              {processing ? "Processando" : segments.length > 0 ? "Reprocessar" : "Gerar"}
            </button>
            {hasResult && (
              <>
                <div className="flex shrink-0 overflow-hidden rounded-md border border-border/60 bg-background">
                  <button
                    type="button"
                    onClick={() => setPreviewMode("split")}
                    className={`flex items-center gap-1 px-2 py-1 text-[10px] font-semibold transition ${
                      previewMode === "split" ? "bg-emerald-600 text-white" : "text-muted-foreground hover:bg-muted"
                    }`}
                    title="Chat dividido (vídeo + chat)"
                  >
                    <LayoutGrid className="h-3 w-3" />
                    Chat
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewMode("overlay")}
                    className={`flex items-center gap-1 px-2 py-1 text-[10px] font-semibold transition ${
                      previewMode === "overlay" ? "bg-emerald-600 text-white" : "text-muted-foreground hover:bg-muted"
                    }`}
                    title="Notificações flutuando sobre o vídeo (iOS glass)"
                  >
                    <Bell className="h-3 w-3" />
                    Notif
                  </button>
                </div>
                {previewMode === "overlay" && (
                  <button
                    type="button"
                    onClick={() => setOverlayCustomize((v) => !v)}
                    className={`flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[10px] font-medium transition ${
                      overlayCustomize
                        ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                        : "border-border/60 bg-background text-muted-foreground hover:bg-muted"
                    }`}
                    title="Personalizar cores e posição"
                  >
                    <Palette className="h-3 w-3" />
                    Estilo
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setFullscreen(true)}
                  className="flex shrink-0 items-center gap-1.5 rounded-md bg-gradient-to-r from-emerald-500 to-teal-600 px-3 py-1 text-[11px] font-bold text-white shadow-[0_0_12px_rgba(16,185,129,0.4)] transition hover:from-emerald-600 hover:to-teal-700"
                  title="Tela cheia para gravar (Esc para sair)"
                >
                  <Maximize2 className="h-3 w-3" />
                  Tela cheia
                </button>
                <button
                  type="button"
                  onClick={saveProject}
                  disabled={!hasResult || processing || saving || recording}
                  className="flex shrink-0 items-center gap-1.5 rounded-md border border-emerald-500/50 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 transition hover:bg-emerald-500/20 disabled:opacity-50"
                  title="Salvar projeto no banco"
                >
                  {saving ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Salvando
                    </>
                  ) : (
                    <>
                      <Save className="h-3 w-3" />
                      Salvar
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={recording ? cancelRecording : downloadVideo}
                  disabled={!hasResult || processing}
                  className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-50 ${
                    recording
                      ? "border-rose-500/50 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20"
                      : "border-border/60 bg-background text-foreground hover:bg-muted"
                  }`}
                  title={recording ? "Parar gravação" : "Baixar vídeo HD (1080×1920, overlay + legenda)"}
                >
                  {recording ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Parar
                    </>
                  ) : (
                    <>
                      <Download className="h-3 w-3" />
                      Baixar
                    </>
                  )}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={reset}
              className="shrink-0 text-[10px] text-muted-foreground hover:text-foreground"
              title="Trocar vídeo"
            >
              trocar
            </button>
          </div>

          {/* Expanded params */}
          {setupExpanded && (
            <div className="space-y-3 rounded-xl border border-border/60 bg-card/60 px-3 py-2.5">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    <span>Duração do segmento</span>
                    <span className="text-emerald-400 tabular-nums">{targetSeg}s</span>
                  </label>
                  <input
                    type="range"
                    min={3}
                    max={15}
                    step={1}
                    value={targetSeg}
                    onChange={(e) => setTargetSeg(Number(e.target.value))}
                    disabled={processing}
                    className="h-1 w-full accent-emerald-600 disabled:opacity-50"
                  />
                </div>
                <div className="space-y-1">
                  <label className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    <span>Tamanho da resposta</span>
                    <span className="text-emerald-400 tabular-nums">{maxTokens}t</span>
                  </label>
                  <input
                    type="range"
                    min={40}
                    max={200}
                    step={10}
                    value={maxTokens}
                    onChange={(e) => setMaxTokens(Number(e.target.value))}
                    disabled={processing}
                    className="h-1 w-full accent-emerald-600 disabled:opacity-50"
                  />
                </div>
              </div>

              {/* Trim range — economiza tokens processando apenas parte do vídeo */}
              <div className="space-y-1.5 border-t border-border/40 pt-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    Intervalo do vídeo
                  </label>
                  <span className={`text-[10px] tabular-nums ${trimValid ? "text-emerald-400" : "text-rose-400"}`}>
                    {trimSummary}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="flex items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 py-1">
                    <span className="text-[10px] text-muted-foreground">De</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={trimStart}
                      onChange={(e) => setTrimStart(e.target.value)}
                      disabled={processing}
                      placeholder="0:00"
                      className="w-full bg-transparent text-[11px] tabular-nums outline-none placeholder:text-muted-foreground/60"
                    />
                  </div>
                  <div className="flex items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 py-1">
                    <span className="text-[10px] text-muted-foreground">Até</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={trimEnd}
                      onChange={(e) => setTrimEnd(e.target.value)}
                      disabled={processing}
                      placeholder="fim"
                      className="w-full bg-transparent text-[11px] tabular-nums outline-none placeholder:text-muted-foreground/60"
                    />
                  </div>
                </div>
                <p className="text-[10px] text-muted-foreground">
                  Formato <span className="font-mono text-foreground">mm:ss</span>. Deixe vazio para processar o vídeo inteiro.
                </p>
              </div>
            </div>
          )}

          {(processing || (progress && !hasResult)) && (
            <div className="rounded-md border border-border/40 bg-muted/30 px-2.5 py-1.5 text-[11px]">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                {processing && <Loader2 className="h-3 w-3 animate-spin text-emerald-400" />}
                {progress}
              </div>
              {progressDetail && <div className="mt-0.5 truncate text-muted-foreground">{progressDetail}</div>}
            </div>
          )}
          {error && (
            <div className="rounded-md border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300">
              {error}
            </div>
          )}
          {recordProgress && (
            <div className="flex items-center gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200">
              {recording && <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-rose-500" />}
              <span className="font-medium">{recordProgress}</span>
            </div>
          )}
          {saveStatus && (
            <div
              className={`rounded-md border px-2.5 py-1.5 text-[11px] ${
                saveStatus.kind === "ok"
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                  : "border-rose-500/40 bg-rose-500/10 text-rose-200"
              }`}
            >
              {saveStatus.msg}
            </div>
          )}

          {/* ── Overlay style panel (only in overlay mode) ────────────── */}
          {previewMode === "overlay" && overlayCustomize && hasResult && (
            <div className="space-y-2.5 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.05] px-3 py-2.5">
              <div className="flex items-center gap-1.5">
                <Palette className="h-3 w-3 text-emerald-400" />
                <span className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                  Estilo das notificações
                </span>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="block text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Cor do glass</span>
                  <div className="flex items-center gap-2 rounded-md border border-border/60 bg-background px-1.5 py-1">
                    <input
                      type="color"
                      value={overlayTint}
                      onChange={(e) => setOverlayTint(e.target.value)}
                      className="h-6 w-7 cursor-pointer rounded border-0 bg-transparent p-0"
                    />
                    <input
                      type="text"
                      value={overlayTint}
                      onChange={(e) => setOverlayTint(e.target.value)}
                      className="w-full bg-transparent font-mono text-[10px] outline-none"
                    />
                  </div>
                </label>
                <label className="space-y-1">
                  <span className="block text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Cor do texto</span>
                  <div className="flex items-center gap-2 rounded-md border border-border/60 bg-background px-1.5 py-1">
                    <input
                      type="color"
                      value={overlayText}
                      onChange={(e) => setOverlayText(e.target.value)}
                      className="h-6 w-7 cursor-pointer rounded border-0 bg-transparent p-0"
                    />
                    <input
                      type="text"
                      value={overlayText}
                      onChange={(e) => setOverlayText(e.target.value)}
                      className="w-full bg-transparent font-mono text-[10px] outline-none"
                    />
                  </div>
                </label>
              </div>

              <div className="space-y-1">
                <label className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  <span>Opacidade do glass</span>
                  <span className="text-emerald-400 tabular-nums">{overlayOpacity}%</span>
                </label>
                <input
                  type="range"
                  min={5}
                  max={70}
                  step={1}
                  value={overlayOpacity}
                  onChange={(e) => setOverlayOpacity(Number(e.target.value))}
                  className="h-1 w-full accent-emerald-600"
                />
              </div>

              <div className="space-y-1.5">
                <label className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  <Move className="h-3 w-3" />
                  Posição
                </label>
                <div className="grid grid-cols-3 gap-1">
                  {POSITION_PRESETS.map((p) => {
                    const active = Math.abs(p.x - overlayPos.x) < 1 && Math.abs(p.y - overlayPos.y) < 1;
                    return (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => setOverlayPos({ x: p.x, y: p.y })}
                        className={`flex aspect-[9/16] items-center justify-center rounded border text-[9px] font-bold transition ${
                          active
                            ? "border-emerald-400 bg-emerald-500/20 text-emerald-300"
                            : "border-border/40 bg-background/50 text-muted-foreground hover:bg-muted"
                        }`}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[10px] text-muted-foreground">Ou arraste a notificação direto no preview.</p>
              </div>

              {/* ── Legendas (fala original) ─────────────────────────────── */}
              <div className="mt-2 space-y-2.5 border-t border-emerald-500/20 pt-2.5">
                <label className="flex cursor-pointer items-center justify-between">
                  <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                    <Captions className="h-3 w-3" />
                    Legenda (fala em inglês)
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowSubtitles((v) => !v)}
                    className={`relative h-4 w-7 rounded-full transition ${
                      showSubtitles ? "bg-emerald-500" : "bg-muted"
                    }`}
                    aria-pressed={showSubtitles}
                  >
                    <span
                      className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-all ${
                        showSubtitles ? "left-3.5" : "left-0.5"
                      }`}
                    />
                  </button>
                </label>

                {showSubtitles && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <label className="space-y-1">
                        <span className="block text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Cor do glass</span>
                        <div className="flex items-center gap-2 rounded-md border border-border/60 bg-background px-1.5 py-1">
                          <input
                            type="color"
                            value={subtitleTint}
                            onChange={(e) => setSubtitleTint(e.target.value)}
                            className="h-6 w-7 cursor-pointer rounded border-0 bg-transparent p-0"
                          />
                          <input
                            type="text"
                            value={subtitleTint}
                            onChange={(e) => setSubtitleTint(e.target.value)}
                            className="w-full bg-transparent font-mono text-[10px] outline-none"
                          />
                        </div>
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Cor do texto</span>
                        <div className="flex items-center gap-2 rounded-md border border-border/60 bg-background px-1.5 py-1">
                          <input
                            type="color"
                            value={subtitleText}
                            onChange={(e) => setSubtitleText(e.target.value)}
                            className="h-6 w-7 cursor-pointer rounded border-0 bg-transparent p-0"
                          />
                          <input
                            type="text"
                            value={subtitleText}
                            onChange={(e) => setSubtitleText(e.target.value)}
                            className="w-full bg-transparent font-mono text-[10px] outline-none"
                          />
                        </div>
                      </label>
                    </div>

                    <div className="space-y-1">
                      <label className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                        <span>Opacidade do glass</span>
                        <span className="text-emerald-400 tabular-nums">{subtitleOpacity}%</span>
                      </label>
                      <input
                        type="range"
                        min={5}
                        max={90}
                        step={1}
                        value={subtitleOpacity}
                        onChange={(e) => setSubtitleOpacity(Number(e.target.value))}
                        className="h-1 w-full accent-emerald-600"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                        <Move className="h-3 w-3" />
                        Posição da legenda
                      </label>
                      <div className="grid grid-cols-3 gap-1">
                        {SUBTITLE_PRESETS.map((p) => {
                          const active = Math.abs(p.x - subtitlePos.x) < 1 && Math.abs(p.y - subtitlePos.y) < 1;
                          return (
                            <button
                              key={`sub-${p.label}`}
                              type="button"
                              onClick={() => setSubtitlePos({ x: p.x, y: p.y })}
                              className={`flex h-7 items-center justify-center rounded border text-[9px] font-bold transition ${
                                active
                                  ? "border-emerald-400 bg-emerald-500/20 text-emerald-300"
                                  : "border-border/40 bg-background/50 text-muted-foreground hover:bg-muted"
                              }`}
                            >
                              {p.label === "T" ? "Topo" : p.label === "C" ? "Centro" : "Base"}
                            </button>
                          );
                        })}
                      </div>
                      <p className="text-[10px] text-muted-foreground">Ou arraste a legenda direto no preview.</p>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Preview (9:16: video on top + chat on bottom) ─────────────────── */}
      {hasResult && videoUrl && (
        <div
          className={
            fullscreen
              ? "fixed inset-0 z-50 flex items-center justify-center bg-black"
              : "flex min-h-0 flex-1 items-center justify-center"
          }
        >
          <div
            className="relative"
            style={
              fullscreen
                ? { height: "100vh", aspectRatio: "9 / 16" }
                : { height: "100%", maxHeight: "100%", aspectRatio: "9 / 16" }
            }
          >
            <button
              type="button"
              onClick={() => setFullscreen((f) => !f)}
              className="absolute right-2 top-2 z-20 flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm transition hover:bg-black/80"
              aria-label={fullscreen ? "Sair de tela cheia" : "Tela cheia"}
              title={fullscreen ? "Sair de tela cheia (Esc)" : "Tela cheia"}
            >
              {fullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </button>
            {previewMode === "split" ? (
              <div className="absolute inset-0 flex flex-col overflow-hidden rounded-2xl border border-border/60 bg-black shadow-[0_25px_60px_rgba(0,0,0,0.45)]">
                {/* Top: video */}
                <div className="relative h-1/2 w-full bg-black">
                  <video
                    ref={setVideoEl}
                    src={videoUrl}
                    className="h-full w-full object-cover"
                    controls={false}
                    playsInline
                    crossOrigin="anonymous"
                  />
                  {/* Custom play overlay */}
                  <button
                    type="button"
                    onClick={togglePlay}
                    className="group absolute inset-0 flex items-center justify-center"
                    aria-label={playing ? "Pausar" : "Reproduzir"}
                  >
                    {!playing && (
                      <div className="flex h-14 w-14 items-center justify-center rounded-full bg-black/55 backdrop-blur-sm transition group-hover:scale-110">
                        <Play className="h-6 w-6 translate-x-[2px] text-white" />
                      </div>
                    )}
                  </button>
                  {/* Time bar */}
                  <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-gradient-to-t from-black/80 to-transparent px-3 pb-2 pt-6 text-[10px] text-white">
                    <span className="tabular-nums">{fmt(currentTime)}</span>
                    <div className="flex-1">
                      <div className="h-1 overflow-hidden rounded-full bg-white/20">
                        <div
                          className="h-full bg-emerald-400"
                          style={{ width: `${videoDuration > 0 ? (currentTime / videoDuration) * 100 : 0}%` }}
                        />
                      </div>
                    </div>
                    <span className="tabular-nums">{fmt(videoDuration)}</span>
                  </div>
                </div>

                {/* Bottom: chat (same visual as tutor page FullBleedChat, scaled down) */}
                <div className="relative flex h-1/2 w-full flex-col overflow-hidden border-t border-white/10 bg-gradient-to-br from-[#0f1a18] via-[#0b141a] to-[#0a0f12]">
                  {/* Header */}
                  <div className="flex shrink-0 items-center gap-2 border-b border-white/[0.07] bg-white/[0.02] px-3 py-2">
                    <div className="relative">
                      <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-400 via-emerald-500 to-teal-700 shadow-[0_0_12px_rgba(16,185,129,0.4)]">
                        <GraduationCap className="h-4 w-4 text-white" />
                      </div>
                      <span className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full border-2 border-[#0b141a] bg-emerald-400" />
                    </div>
                    <div className="flex flex-1 flex-col">
                      <span className="text-[12px] font-bold leading-tight text-white">Tutor de Inglês</span>
                      <span className="text-[9px] font-medium text-emerald-300/80">
                        ao vivo · {visibleSegments.length}/{segments.length}
                      </span>
                    </div>
                    {profile && (
                      <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-emerald-300 ring-1 ring-emerald-400/30">
                        {profile.cefrLevel}
                      </span>
                    )}
                  </div>

                  {/* Messages */}
                  <div
                    ref={chatScrollRef}
                    onScroll={handleChatScroll}
                    className={`wa-chat-scroll flex-1 space-y-1.5 overflow-y-auto px-3 py-2 ${chatScrolling ? "is-scrolling" : ""}`}
                    style={{
                      backgroundImage:
                        "radial-gradient(circle at 20% 0%, rgba(16,185,129,0.06), transparent 55%), radial-gradient(circle at 80% 100%, rgba(20,184,166,0.05), transparent 55%)",
                    }}
                  >
                    {visibleSegments.length === 0 ? (
                      <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-white/40">
                        <Play className="h-6 w-6" />
                        <p className="text-[11px]">Toque play no vídeo para ver as respostas</p>
                      </div>
                    ) : (
                      visibleSegments.flatMap((seg) => [
                        <StudioBubble key={`u-${seg.index}`} role="user" text={seg.text} time={fmt(seg.start)} />,
                        <StudioBubble key={`b-${seg.index}`} role="assistant" text={seg.bot_reply} time={fmt(seg.start)} />,
                      ])
                    )}
                  </div>
                </div>
              </div>
            ) : (
              /* ── Overlay mode: full-bleed video + floating iOS-glass notifications ── */
              <div
                ref={overlayHostRef}
                className="absolute inset-0 overflow-hidden rounded-2xl border border-border/60 bg-black shadow-[0_25px_60px_rgba(0,0,0,0.45)]"
              >
                <video
                  ref={setVideoEl}
                  src={videoUrl}
                  className="h-full w-full object-cover"
                  controls={false}
                  playsInline
                  crossOrigin="anonymous"
                />
                {/* Play overlay (only when paused) */}
                {!playing && (
                  <button
                    type="button"
                    onClick={togglePlay}
                    className="group absolute inset-0 z-10 flex items-center justify-center"
                    aria-label="Reproduzir"
                  >
                    <div className="flex h-16 w-16 items-center justify-center rounded-full bg-black/45 backdrop-blur-md transition group-hover:scale-110">
                      <Play className="h-7 w-7 translate-x-[2px] text-white" />
                    </div>
                  </button>
                )}
                {/* Tap-to-pause overlay when playing (sits below notifications) */}
                {playing && (
                  <button
                    type="button"
                    onClick={togglePlay}
                    className="absolute inset-0 z-0"
                    aria-label="Pausar"
                  />
                )}
                {/* Minimal time strip */}
                <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex items-center gap-2 bg-gradient-to-t from-black/60 to-transparent px-4 pb-3 pt-8 text-[10px] text-white/80">
                  <span className="tabular-nums">{fmt(currentTime)}</span>
                  <div className="flex-1">
                    <div className="h-[3px] overflow-hidden rounded-full bg-white/20">
                      <div
                        className="h-full bg-white/85"
                        style={{ width: `${videoDuration > 0 ? (currentTime / videoDuration) * 100 : 0}%` }}
                      />
                    </div>
                  </div>
                  <span className="tabular-nums">{fmt(videoDuration)}</span>
                </div>

                {/* Floating notification stack */}
                {overlayStack.length > 0 && (
                  <div
                    onPointerDown={onOverlayDragStart}
                    onPointerMove={onOverlayDragMove}
                    onPointerUp={onOverlayDragEnd}
                    onPointerCancel={onOverlayDragEnd}
                    className="absolute z-20 w-[78%] max-w-[360px] cursor-grab touch-none space-y-2 active:cursor-grabbing"
                    style={{
                      left: `${overlayPos.x}%`,
                      top: `${overlayPos.y}%`,
                      transform: "translate(-50%, -50%)",
                    }}
                  >
                    {overlayStack.map((seg, i) => (
                      <GlassNotification
                        key={`notif-${seg.index}`}
                        text={seg.bot_reply}
                        time={fmt(seg.start)}
                        tint={overlayBg}
                        textColor={overlayText}
                        depth={i}
                      />
                    ))}
                  </div>
                )}

                {/* Floating subtitle (spoken English) */}
                {showSubtitles && currentSpoken && (
                  <div
                    onPointerDown={onSubtitleDragStart}
                    onPointerMove={onSubtitleDragMove}
                    onPointerUp={onSubtitleDragEnd}
                    onPointerCancel={onSubtitleDragEnd}
                    className="absolute z-20 w-[86%] max-w-[420px] cursor-grab touch-none active:cursor-grabbing"
                    style={{
                      left: `${subtitlePos.x}%`,
                      top: `${subtitlePos.y}%`,
                      transform: "translate(-50%, -50%)",
                    }}
                  >
                    <GlassSubtitle
                      key={`sub-${currentSpoken.index}`}
                      text={currentSpoken.text}
                      tint={subtitleBg}
                      textColor={subtitleText}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function StudioBubble({ role, text, time }: { role: "user" | "assistant"; text: string; time: string }) {
  const isUser = role === "user";
  return (
    <div className={`flex animate-in fade-in slide-in-from-bottom-1 duration-300 ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-2.5 py-1.5 text-[11.5px] leading-snug shadow-sm ${
          isUser
            ? "rounded-tr-sm bg-[#005c4b] text-white"
            : "rounded-tl-sm bg-white/[0.06] text-white ring-1 ring-white/10"
        }`}
      >
        <div>{text}</div>
        <div className={`mt-0.5 text-right text-[9px] ${isUser ? "text-white/60" : "text-white/40"}`}>{time}</div>
      </div>
    </div>
  );
}

function GlassNotification({
  text,
  time,
  tint,
  textColor,
  depth,
}: {
  text: string;
  time: string;
  tint: string;
  textColor: string;
  depth: number;
}) {
  // Older cards (depth > 0) shrink slightly to suggest a stack
  const scale = depth === 0 ? 1 : 0.96;
  const opacity = depth === 0 ? 1 : 0.78;
  // Subtle text color variants for secondary content
  const subColor = `${textColor}99`; // ~60% alpha (hex8)
  const labelColor = `${textColor}cc`; // ~80% alpha
  return (
    <div
      className="animate-in fade-in slide-in-from-top-2 duration-300"
      style={{ transform: `scale(${scale})`, opacity, transformOrigin: "top center" }}
    >
      <div
        className="relative overflow-hidden rounded-[22px] px-3 py-2.5"
        style={{
          background: tint,
          backdropFilter: "blur(28px) saturate(180%)",
          WebkitBackdropFilter: "blur(28px) saturate(180%)",
          boxShadow:
            "inset 0 1px 0 rgba(255,255,255,0.22), inset 0 0 0 1px rgba(255,255,255,0.10), 0 12px 30px rgba(0,0,0,0.35)",
          color: textColor,
        }}
      >
        {/* iOS-style top sheen */}
        <div
          className="pointer-events-none absolute inset-x-0 top-0 h-1/2 opacity-60"
          style={{
            background:
              "linear-gradient(to bottom, rgba(255,255,255,0.12), rgba(255,255,255,0))",
          }}
        />
        <div className="relative flex items-start gap-2.5">
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.25)]"
            style={{
              background:
                "linear-gradient(135deg, rgba(16,185,129,0.95), rgba(13,148,136,0.95))",
            }}
          >
            <GraduationCap className="h-4 w-4 text-white" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-2">
              <span
                className="truncate text-[11px] font-semibold tracking-tight"
                style={{ color: labelColor }}
              >
                Tutor de Inglês
              </span>
              <span className="shrink-0 text-[10px] tabular-nums" style={{ color: subColor }}>
                {time}
              </span>
            </div>
            <div
              className="mt-0.5 whitespace-pre-wrap break-words text-[12px] leading-snug"
              style={{ color: textColor }}
            >
              {text}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function GlassSubtitle({
  text,
  tint,
  textColor,
}: {
  text: string;
  tint: string;
  textColor: string;
}) {
  return (
    <div
      key={text}
      className="animate-in fade-in zoom-in-95 duration-200"
    >
      <div
        className="relative overflow-hidden rounded-[18px] px-4 py-2"
        style={{
          background: tint,
          backdropFilter: "blur(24px) saturate(180%)",
          WebkitBackdropFilter: "blur(24px) saturate(180%)",
          boxShadow:
            "inset 0 1px 0 rgba(255,255,255,0.20), inset 0 0 0 1px rgba(255,255,255,0.10), 0 8px 24px rgba(0,0,0,0.35)",
          color: textColor,
        }}
      >
        <div
          className="pointer-events-none absolute inset-x-0 top-0 h-1/2 opacity-50"
          style={{
            background:
              "linear-gradient(to bottom, rgba(255,255,255,0.10), rgba(255,255,255,0))",
          }}
        />
        <div
          className="relative whitespace-pre-wrap break-words text-center text-[13.5px] font-medium leading-snug tracking-tight"
          style={{ color: textColor, textShadow: "0 1px 2px rgba(0,0,0,0.35)" }}
        >
          {text}
        </div>
      </div>
    </div>
  );
}

// ── Canvas drawing helpers (used by download/recording) ─────────────────────────

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number, r: number,
) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n/)) {
    const words = para.split(/\s+/).filter(Boolean);
    let line = "";
    for (const w of words) {
      const test = line ? `${line} ${w}` : w;
      if (ctx.measureText(test).width > maxWidth && line) {
        out.push(line);
        line = w;
      } else {
        line = test;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

function withAlpha(hexOrRgba: string, alpha: number): string {
  // input is rgba(r,g,b,a); rebuild with new alpha
  const m = hexOrRgba.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (m) return `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${alpha})`;
  return hexOrRgba;
}

function drawNotificationStack(
  ctx: CanvasRenderingContext2D,
  W: number, H: number,
  stack: StudioSegment[],
  pos: { x: number; y: number },
  tint: string,
  textColor: string,
  fmtTime: (s: number) => string,
) {
  const cardW = W * 0.78;
  const padX = 28;
  const padY = 22;
  const titleSize = 22;
  const bodySize = 26;
  const lineH = bodySize * 1.28;
  const gap = 14;
  const avatarSize = 56;
  const avatarGap = 18;
  const bodyX0 = padX + avatarSize + avatarGap;

  // Pre-compute card heights & total stack height for vertical centering
  const layouts = stack.map((seg) => {
    ctx.font = `500 ${bodySize}px system-ui, -apple-system, sans-serif`;
    const lines = wrapCanvasText(ctx, seg.bot_reply, cardW - bodyX0 - padX);
    const cardH = padY * 2 + titleSize * 1.5 + lines.length * lineH;
    return { seg, lines, cardH };
  });

  const totalH = layouts.reduce((acc, l) => acc + l.cardH, 0) + (layouts.length - 1) * gap;
  const cx = (pos.x / 100) * W;
  const cy = (pos.y / 100) * H;
  let y = cy - totalH / 2;
  const xCenter = cx;

  layouts.forEach(({ seg, lines, cardH }, i) => {
    const isTop = i === 0;
    const scale = isTop ? 1 : 0.96;
    const alpha = isTop ? 1 : 0.78;
    const w = cardW * scale;
    const x = xCenter - w / 2;

    ctx.save();
    ctx.globalAlpha = alpha;

    // Drop shadow
    ctx.shadowColor = "rgba(0,0,0,0.35)";
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 10;
    ctx.fillStyle = tint;
    drawRoundedRectPath(ctx, x, y, w, cardH, 32);
    ctx.fill();
    ctx.shadowColor = "transparent";

    // Inner top highlight
    const grad = ctx.createLinearGradient(x, y, x, y + cardH / 2);
    grad.addColorStop(0, "rgba(255,255,255,0.18)");
    grad.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = grad;
    drawRoundedRectPath(ctx, x, y, w, cardH, 32);
    ctx.fill();

    // Border
    ctx.strokeStyle = "rgba(255,255,255,0.15)";
    ctx.lineWidth = 1.5;
    drawRoundedRectPath(ctx, x, y, w, cardH, 32);
    ctx.stroke();

    // Avatar tile
    const ax = x + padX;
    const ay = y + padY;
    const ag = ctx.createLinearGradient(ax, ay, ax + avatarSize, ay + avatarSize);
    ag.addColorStop(0, "rgba(16,185,129,0.95)");
    ag.addColorStop(1, "rgba(13,148,136,0.95)");
    ctx.fillStyle = ag;
    drawRoundedRectPath(ctx, ax, ay, avatarSize, avatarSize, 14);
    ctx.fill();

    // Graduation cap glyph (simplified — "T")
    ctx.fillStyle = "#fff";
    ctx.font = "bold 30px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("T", ax + avatarSize / 2, ay + avatarSize / 2 + 2);

    // Header label
    ctx.fillStyle = withAlpha(`rgba(0,0,0,1)`, 1); // overridden next
    ctx.fillStyle = textColor;
    ctx.globalAlpha = alpha * 0.85;
    ctx.font = `600 ${titleSize}px system-ui, -apple-system, sans-serif`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    const headerY = y + padY + 2;
    ctx.fillText("Tutor de Inglês", x + bodyX0, headerY);

    // Time (right)
    ctx.globalAlpha = alpha * 0.55;
    ctx.font = `400 ${titleSize - 4}px system-ui, -apple-system, sans-serif`;
    ctx.textAlign = "right";
    ctx.fillText(fmtTime(seg.start), x + w - padX, headerY + 4);

    // Body text
    ctx.globalAlpha = alpha;
    ctx.fillStyle = textColor;
    ctx.font = `500 ${bodySize}px system-ui, -apple-system, sans-serif`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    const bodyY = y + padY + titleSize * 1.5;
    lines.forEach((line, li) => {
      ctx.fillText(line, x + bodyX0, bodyY + li * lineH);
    });

    ctx.restore();
    y += cardH + gap;
  });
}

function drawCanvasSubtitle(
  ctx: CanvasRenderingContext2D,
  W: number, H: number,
  text: string,
  pos: { x: number; y: number },
  tint: string,
  textColor: string,
) {
  const padX = 32;
  const padY = 18;
  const fontSize = 30;
  ctx.font = `500 ${fontSize}px system-ui, -apple-system, sans-serif`;
  const maxInnerW = W * 0.86 - padX * 2;
  const lines = wrapCanvasText(ctx, text, maxInnerW);
  const lineH = fontSize * 1.28;
  const h = padY * 2 + lines.length * lineH;
  let widest = 0;
  for (const l of lines) widest = Math.max(widest, ctx.measureText(l).width);
  const w = Math.min(W * 0.92, Math.max(widest + padX * 2, 200));

  const cx = (pos.x / 100) * W;
  const cy = (pos.y / 100) * H;
  const x = cx - w / 2;
  const y = cy - h / 2;

  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.4)";
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 6;
  ctx.fillStyle = tint;
  drawRoundedRectPath(ctx, x, y, w, h, 22);
  ctx.fill();
  ctx.shadowColor = "transparent";

  const grad = ctx.createLinearGradient(x, y, x, y + h / 2);
  grad.addColorStop(0, "rgba(255,255,255,0.15)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = grad;
  drawRoundedRectPath(ctx, x, y, w, h, 22);
  ctx.fill();

  ctx.strokeStyle = "rgba(255,255,255,0.12)";
  ctx.lineWidth = 1.2;
  drawRoundedRectPath(ctx, x, y, w, h, 22);
  ctx.stroke();

  ctx.fillStyle = textColor;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `500 ${fontSize}px system-ui, -apple-system, sans-serif`;
  ctx.shadowColor = "rgba(0,0,0,0.45)";
  ctx.shadowBlur = 4;
  ctx.shadowOffsetY = 2;
  lines.forEach((line, i) => {
    ctx.fillText(line, cx, y + padY + i * lineH + lineH / 2);
  });
  ctx.restore();
}

// ── Main page ──────────────────────────────────────────────────────────────────

function InglesPage() {
  const [contact, setContact] = useState<Contact | null>(null);
  const [profile, setProfile] = useState<StudentProfile | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [convId] = useState(() => crypto.randomUUID());
  const [isListening, setIsListening] = useState(false);
  const [rightTab, setRightTab] = useState<"chat" | "studio">("chat");
  const [mockupMode, setMockupMode] = useState<"tiktok" | "free" | "fullbleed">("tiktok");
  const [mockupWidth, setMockupWidth] = useState(280);
  const [fullbleedFit, setFullbleedFit] = useState(true);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const r = entry.contentRect;
      setStageSize({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitWidth = Math.max(
    220,
    Math.floor(Math.min(stageSize.w, stageSize.h * (9 / 8)))
  );

  const switchMode = (next: "tiktok" | "free" | "fullbleed") => {
    setMockupMode(next);
    if (next === "tiktok") setMockupWidth(280);
    else if (next === "fullbleed") { setMockupWidth(520); setFullbleedFit(true); }
  };
  const bottomRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollHideTimer = useRef<number | null>(null);
  const [chatScrolling, setChatScrolling] = useState(false);

  const handleChatScroll = () => {
    setChatScrolling(true);
    if (scrollHideTimer.current) window.clearTimeout(scrollHideTimer.current);
    scrollHideTimer.current = window.setTimeout(() => setChatScrolling(false), 700);
  };

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  useEffect(() => {
    if (!contact) { setProfile(null); return; }
    setProfileLoading(true);
    apiFetch<StudentProfile>(`/student-profiles/contact/${contact.id}`)
      .then((p) => setProfile(p))
      .catch(() => setProfile(null))
      .finally(() => setProfileLoading(false));
  }, [contact]);

  const hasSpeech =
    typeof window !== "undefined" &&
    (!!window.SpeechRecognition || !!window.webkitSpeechRecognition);

  const toggleMic = () => {
    const SR = window.SpeechRecognition ?? window.webkitSpeechRecognition;
    if (!SR) return;
    if (isListening) { setIsListening(false); return; }
    const r = new SR();
    r.lang = "en-US";
    r.continuous = false;
    r.interimResults = false;
    r.onresult = (e: SpeechRecognitionEvent) => {
      const t = e.results[0][0].transcript;
      setInput((prev) => (prev ? `${prev} ${t}` : t));
    };
    r.onend = () => setIsListening(false);
    r.start();
    setIsListening(true);
  };

  const send = async () => {
    if (!input.trim() || sending || !contact) return;

    const userMsg: ChatMessage = { role: "user", content: input.trim() };
    const history = messages.map((m) => ({ role: m.role, content: m.content }));

    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setSending(true);

    try {
      const res = await fetch(`${AI_URL}/tutor/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: userMsg.content,
          contact_id: contact.id,
          tenant_id: "", // resolved server-side from contact
          conversation_id: convId,
          history,
        }),
      });
      const data = (await res.json()) as TutorRunResponse;
      const toolsUsed = [...new Set(data.tool_calls.map((t) => t.tool_name))];
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: data.reply, toolsUsed },
      ]);
      // Refresh profile after session
      if (contact) {
        apiFetch<StudentProfile>(`/student-profiles/contact/${contact.id}`)
          .then((p) => setProfile(p))
          .catch(() => {});
      }
    } catch {
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: "⚠️ Erro ao conectar com o tutor. Tente novamente.", toolsUsed: [] },
      ]);
    } finally {
      setSending(false);
    }
  };

  const sendAudio = async (file: File) => {
    if (!contact || sending) return;

    const url = URL.createObjectURL(file);
    const duration = await new Promise<number>((resolve) => {
      const a = new Audio();
      a.preload = "metadata";
      a.onloadedmetadata = () => resolve(isFinite(a.duration) ? a.duration : 0);
      a.onerror = () => resolve(0);
      a.src = url;
    });

    setMessages((prev) => [...prev, { role: "user", content: "[áudio]", audio: { url, duration } }]);
    setSending(true);

    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result as string;
          resolve(result.split(",")[1] ?? "");
        };
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });

      const transRes = await fetch(`${AI_URL}/audio/transcribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audio_base64: base64,
          filename: file.name || "audio.ogg",
          tenant_id: "",
          contact_id: contact.id,
        }),
      });
      if (!transRes.ok) throw new Error("transcribe failed");
      const transData = (await transRes.json()) as { transcript: string };
      const transcript = (transData.transcript || "").trim();

      setMessages((prev) =>
        prev.map((m, i, arr) =>
          i === arr.length - 1 ? { ...m, content: transcript || "[áudio]" } : m,
        ),
      );

      const history = messages.map((m) => ({ role: m.role, content: m.content }));

      const tutorRes = await fetch(`${AI_URL}/tutor/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: `[Áudio enviado pelo aluno para análise/explicação]\n[Transcrição]: "${transcript || "(sem transcrição)"}"`,
          contact_id: contact.id,
          tenant_id: "",
          conversation_id: convId,
          history,
        }),
      });
      const data = (await tutorRes.json()) as TutorRunResponse;
      const toolsUsed = [...new Set(data.tool_calls.map((t) => t.tool_name))];
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: data.reply, toolsUsed },
      ]);
      if (contact) {
        apiFetch<StudentProfile>(`/student-profiles/contact/${contact.id}`)
          .then((p) => setProfile(p))
          .catch(() => {});
      }
    } catch {
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: "⚠️ Erro ao processar áudio. Tente novamente.", toolsUsed: [] },
      ]);
    } finally {
      setSending(false);
    }
  };

  const clearChat = () => setMessages([]);

  return (
    <div className="flex h-[calc(100vh-5rem)] flex-col gap-4">
      <PageHeader
        title="Tutor de Inglês"
        description="Chat com o tutor IA — adaptado ao nível CEFR do aluno, com análise de áudio e conteúdo viral."
        actions={
          messages.length > 0 ? (
            <Button size="sm" variant="outline" onClick={clearChat} className="gap-1.5">
              <RefreshCw className="h-3.5 w-3.5" />
              Nova sessão
            </Button>
          ) : undefined
        }
      />

      <div className="flex flex-1 gap-4 overflow-hidden">
        {/* ── Left panel: student selector + profile ──────────────────────── */}
        <div className="flex w-72 shrink-0 flex-col gap-4">
          <div className="space-y-2">
            <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <User className="h-3.5 w-3.5" />
              Aluno
            </label>
            <ContactPicker selected={contact} onSelect={(c) => { setContact(c); setMessages([]); }} />
          </div>

          {profileLoading && (
            <div className="flex items-center gap-2 rounded-lg border border-border/40 bg-muted/20 px-3 py-4 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Carregando perfil...
            </div>
          )}

          {profile && !profileLoading && <ProfileCard profile={profile} />}

          {!contact && (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border/60 bg-muted/10 py-8 text-center">
              <BookOpen className="h-8 w-8 text-muted-foreground/30" />
              <p className="text-xs text-muted-foreground">Selecione um aluno para começar a sessão</p>
            </div>
          )}

          {/* Studio hint */}
          {contact && rightTab === "studio" && (
            <div className="space-y-2 rounded-xl border border-emerald-500/20 bg-emerald-500/[0.04] p-3">
              <div className="flex items-center gap-1.5">
                <Video className="h-3.5 w-3.5 text-emerald-400" />
                <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">TikTok Studio</p>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                Envie um vídeo em inglês. O tutor analisa o áudio, divide em frases e gera comentários sincronizados com o tempo do vídeo — prontos para gravar em tela cheia.
              </p>
              <div className="space-y-1 text-[10px] text-muted-foreground">
                <p>• <span className="text-emerald-400">1.</span> Selecione vídeo</p>
                <p>• <span className="text-emerald-400">2.</span> Ajuste duração/tamanho (opcional)</p>
                <p>• <span className="text-emerald-400">3.</span> Clique em <strong>Tela cheia</strong> e grave</p>
              </div>
            </div>
          )}

          {/* Quick prompts (chat-only) */}
          {contact && messages.length === 0 && rightTab === "chat" && (
            <div className="space-y-2">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Sugestões de início</p>
              {[
                "Hello! Let's practice English today.",
                "Can you give me a lesson on past tense?",
                "I want to learn some common expressions.",
                "Rate my English: I go to the gym yesterday.",
              ].map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => setInput(prompt)}
                  className="block w-full rounded-lg border border-border/40 bg-muted/20 px-3 py-2 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                >
                  {prompt}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* ── Right panel: tabs (Chat preview | TikTok Studio) ───────────── */}
        <div className="flex flex-1 flex-col gap-2 overflow-hidden">
          {/* Tabs */}
          <div className="flex shrink-0 items-center gap-1 rounded-lg border border-border/60 bg-card p-1">
            <button
              type="button"
              onClick={() => setRightTab("chat")}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                rightTab === "chat"
                  ? "bg-emerald-600 text-white shadow-sm"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <Sparkles className="h-3.5 w-3.5" />
              Preview do chat
            </button>
            <button
              type="button"
              onClick={() => setRightTab("studio")}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                rightTab === "studio"
                  ? "bg-emerald-600 text-white shadow-sm"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <Video className="h-3.5 w-3.5" />
              TikTok Studio
            </button>
          </div>

          {rightTab === "studio" ? (
            <TikTokStudio contact={contact} profile={profile} tenantId="" />
          ) : (
          <>
          {/* Size / mode toolbar */}
          <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-card px-3 py-2 text-xs">
            <span className="font-semibold text-muted-foreground">Modo:</span>
            <div className="flex overflow-hidden rounded-md border border-border bg-background">
              <button
                type="button"
                onClick={() => switchMode("tiktok")}
                className={`px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  mockupMode === "tiktok" ? "bg-emerald-600 text-white" : "text-muted-foreground hover:bg-muted"
                }`}
              >
                iPhone 9:16
              </button>
              <button
                type="button"
                onClick={() => switchMode("fullbleed")}
                className={`px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  mockupMode === "fullbleed" ? "bg-emerald-600 text-white" : "text-muted-foreground hover:bg-muted"
                }`}
              >
                Chat full
              </button>
              <button
                type="button"
                onClick={() => switchMode("free")}
                className={`px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  mockupMode === "free" ? "bg-emerald-600 text-white" : "text-muted-foreground hover:bg-muted"
                }`}
              >
                Livre
              </button>
            </div>
            {mockupMode === "fullbleed" && (
              <button
                type="button"
                onClick={() => setFullbleedFit((v) => !v)}
                className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  fullbleedFit
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                    : "border-border bg-background text-muted-foreground hover:bg-muted"
                }`}
                title="Ajustar o chat para preencher toda a área disponível"
              >
                {fullbleedFit ? "✓ Ocupar área" : "Ocupar área"}
              </button>
            )}
            <div className="ml-2 flex flex-1 items-center gap-2 min-w-[180px]">
              <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Tamanho</span>
              <input
                type="range"
                min={220}
                max={780}
                value={mockupMode === "fullbleed" && fullbleedFit ? fitWidth : mockupWidth}
                disabled={mockupMode === "fullbleed" && fullbleedFit}
                onChange={(e) => setMockupWidth(Number(e.target.value))}
                className="h-1 flex-1 accent-emerald-600 disabled:opacity-40"
              />
              <span className="w-14 text-right text-[11px] tabular-nums text-muted-foreground">
                {mockupMode === "fullbleed" && fullbleedFit ? fitWidth : mockupWidth}px
              </span>
            </div>
            <button
              type="button"
              onClick={() => switchMode("tiktok")}
              className="rounded border border-border bg-background px-2 py-1 text-[10px] text-muted-foreground hover:bg-muted"
              title="Restaurar padrão"
            >
              ↺
            </button>
          </div>

          {/* Stage */}
          <div
            ref={stageRef}
            className={`flex flex-1 items-center justify-center ${
              mockupMode === "fullbleed" && fullbleedFit ? "overflow-hidden p-2" : "overflow-auto py-6"
            }`}
          >
            {mockupMode === "fullbleed" ? (
              <FullBleedChat
                width={fullbleedFit ? fitWidth : mockupWidth}
                messages={messages}
                sending={sending}
                input={input}
                setInput={setInput}
                send={send}
                contact={contact}
                profile={profile}
                isListening={isListening}
                toggleMic={toggleMic}
                hasSpeech={hasSpeech}
                fileInputRef={fileInputRef}
                sendAudio={sendAudio}
                bottomRef={bottomRef}
                chatScrolling={chatScrolling}
                handleChatScroll={handleChatScroll}
              />
            ) : (
            <div className="relative flex items-center justify-center">
              {mockupMode === "tiktok" && (
                <div
                  className="pointer-events-none absolute rounded-2xl border-2 border-dashed border-emerald-500/40 bg-emerald-500/[0.04]"
                  style={{
                    width: `${mockupWidth * (19.5 / 8)}px`,
                    height: `${mockupWidth * (19.5 / 9)}px`,
                  }}
                >
                  <span className="absolute -top-5 left-0 whitespace-nowrap text-[10px] font-semibold uppercase tracking-wider text-emerald-600">
                    TikTok 9:16 — metade inferior
                  </span>
                </div>
              )}
              <div
                className="relative z-10 shrink-0"
                style={{ width: `${mockupWidth}px`, aspectRatio: "9 / 19.5" }}
              >
                <div
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "400px",
                    aspectRatio: "9 / 19.5",
                    transform: `scale(${mockupWidth / 400})`,
                    transformOrigin: "top left",
                  }}
                >
            {/* iPhone frame */}
            <div className="absolute inset-0 overflow-hidden rounded-[55px] border-[12px] border-[#0a0a0a] bg-[#0a0a0a] shadow-[0_25px_60px_rgba(0,0,0,0.45),inset_0_0_0_1.5px_#2a2a2a]">
              {/* Dynamic island */}
              <div className="absolute left-1/2 top-1.5 z-30 flex h-[26px] w-[105px] -translate-x-1/2 items-center justify-end gap-1.5 rounded-full bg-black pr-2">
                <span className="block h-1.5 w-1.5 rounded-full bg-zinc-700" />
              </div>

              {/* Screen */}
              <div className="relative flex h-full w-full flex-col overflow-hidden rounded-[44px] bg-[#0b141a]">
                {/* iOS status bar */}
                <div className="flex h-10 items-end justify-between bg-[#202c33] px-7 pb-1.5 text-[12px] font-semibold text-white">
                  <span>{nowHHMM()}</span>
                  <div className="flex items-center gap-1">
                    <Signal className="h-3 w-3" />
                    <Wifi className="h-3 w-3" />
                    <Battery className="h-3.5 w-3.5" />
                  </div>
                </div>

                {/* WhatsApp header */}
                <div className="flex items-center gap-2 bg-[#202c33] px-2 py-2 text-white">
                  <ChevronLeft className="h-5 w-5 text-emerald-400" />
                  <div className="flex h-9 w-9 items-center justify-center rounded-full bg-emerald-700">
                    <GraduationCap className="h-4 w-4 text-white" />
                  </div>
                  <div className="flex flex-1 flex-col">
                    <span className="text-[15px] font-semibold leading-tight">Tutor de Inglês</span>
                    <span className="text-[11px] text-white/55">
                      {sending ? "digitando..." : "online"}
                    </span>
                  </div>
                  <Search className="h-4 w-4 text-white/70" />
                  <MoreVertical className="h-4 w-4 text-white/70" />
                </div>

                {/* Messages — WA wallpaper */}
                <div
                  onScroll={handleChatScroll}
                  className={`wa-chat-scroll flex-1 space-y-1.5 overflow-y-auto px-2.5 py-3 ${chatScrolling ? "is-scrolling" : ""}`}
                  style={{
                    backgroundColor: "#0b141a",
                    backgroundImage: WA_WALLPAPER,
                    backgroundSize: "90px 90px",
                  }}
                >
                  {messages.length === 0 && !sending && (
                    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                      <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-900/40">
                        <GraduationCap className="h-7 w-7 text-emerald-400" />
                      </div>
                      <div>
                        <p className="text-sm font-semibold text-white">Tutor de Inglês</p>
                        <p className="mt-0.5 text-xs text-white/50">
                          {contact ? "Envie uma mensagem para começar" : "Selecione um aluno"}
                        </p>
                      </div>
                      {profile && (
                        <span className="rounded-full bg-emerald-900/40 px-3 py-1 text-[11px] font-semibold text-emerald-300">
                          Nível {profile.cefrLevel}
                        </span>
                      )}
                    </div>
                  )}

                  {messages.map((msg, i) => (
                    <ChatBubble key={i} msg={msg} time={nowHHMM()} />
                  ))}

                  {sending && (
                    <div className="flex animate-in fade-in slide-in-from-bottom-2 duration-300 justify-start">
                      <div className="rounded-2xl rounded-tl-sm bg-[#202c33] px-3 py-2">
                        <div className="flex gap-1">
                          {[0, 1, 2].map((i) => (
                            <span
                              key={i}
                              className="h-1.5 w-1.5 animate-bounce rounded-full bg-white/60"
                              style={{ animationDelay: `${i * 150}ms` }}
                            />
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                  <div ref={bottomRef} />
                </div>

                {/* WA input bar */}
                <div className="flex items-center gap-1 bg-[#0b141a] pl-1.5 pr-8 py-2 pb-5">
                  <button
                    type="button"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white/60 hover:bg-white/5"
                    title="Anexar"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                  <div className="flex flex-1 items-center gap-1 rounded-full bg-[#202c33] px-2 py-1">
                    <Smile className="h-4 w-4 shrink-0 text-white/60" />
                    <textarea
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
                      }}
                      placeholder={contact ? "Mensagem" : "Selecione um aluno primeiro"}
                      rows={1}
                      disabled={!contact || sending}
                      className="max-h-[100px] min-h-[20px] flex-1 resize-none bg-transparent text-[13px] text-white outline-none placeholder:text-white/40 disabled:cursor-not-allowed"
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={!contact || sending}
                      className="shrink-0 text-white/60 hover:text-white disabled:opacity-40"
                      title="Anexar áudio"
                    >
                      <Paperclip className="h-4 w-4 -rotate-45" />
                    </button>
                    <Camera className="h-4 w-4 shrink-0 text-white/60" />
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="audio/*"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void sendAudio(f);
                        e.target.value = "";
                      }}
                    />
                  </div>
                  {input.trim() ? (
                    <button
                      type="button"
                      onClick={() => void send()}
                      disabled={!contact || sending}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-white shadow-md hover:bg-emerald-700 disabled:opacity-50"
                      title="Enviar"
                    >
                      {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={toggleMic}
                      disabled={!contact || sending || !hasSpeech}
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full shadow-md disabled:opacity-50 ${
                        isListening
                          ? "animate-pulse bg-rose-600 text-white"
                          : "bg-emerald-600 text-white hover:bg-emerald-700"
                      }`}
                      title={isListening ? "Parar gravação" : "Ditar em inglês"}
                    >
                      {isListening ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
                </div>
              </div>
            )}
          </div>
          </>
          )}
        </div>
      </div>
    </div>
  );
}

// Web Speech API types
declare global {
  interface Window {
    SpeechRecognition?: new () => SpeechRecognitionInstance;
    webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
  }
}
interface SpeechRecognitionInstance extends EventTarget {
  lang: string; continuous: boolean; interimResults: boolean;
  start(): void; stop(): void;
  onresult: ((e: SpeechRecognitionEvent) => void) | null;
  onerror: ((e: Event) => void) | null;
  onend: (() => void) | null;
}
interface SpeechRecognitionEvent extends Event {
  results: SpeechRecognitionResultList;
}
