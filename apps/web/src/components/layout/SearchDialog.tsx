import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Briefcase, Calendar, FileText, Loader2, Search, Users } from "lucide-react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { searchService, type SearchResult, type SearchResults } from "@/services/searchService";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const CATEGORIES: { key: keyof SearchResults; label: string; icon: typeof Search }[] = [
  { key: "contacts", label: "Contatos", icon: Users },
  { key: "cases", label: "Casos", icon: Briefcase },
  { key: "events", label: "Eventos", icon: Calendar },
  { key: "documents", label: "Documentos", icon: FileText },
];

export function SearchDialog({ open, onOpenChange }: Props) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Focus input when opened
  useEffect(() => {
    if (open) {
      setQuery("");
      setResults(null);
      setActiveIdx(0);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [open]);

  // Debounced search
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!query.trim() || query.trim().length < 2) { setResults(null); return; }
    setLoading(true);
    debounceRef.current = setTimeout(async () => {
      try {
        const res = await searchService.search(query);
        setResults(res);
        setActiveIdx(0);
      } finally {
        setLoading(false);
      }
    }, 300);
  }, [query]);

  // Flatten all results for keyboard nav
  const flat: (SearchResult & { category: string })[] = results
    ? CATEGORIES.flatMap((cat) =>
        results[cat.key].map((r) => ({ ...r, category: cat.label })),
      )
    : [];

  const handleSelect = (href: string) => {
    onOpenChange(false);
    navigate({ to: href as never });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActiveIdx((i) => Math.min(i + 1, flat.length - 1)); }
    if (e.key === "ArrowUp") { e.preventDefault(); setActiveIdx((i) => Math.max(i - 1, 0)); }
    if (e.key === "Enter" && flat[activeIdx]) handleSelect(flat[activeIdx].href);
    if (e.key === "Escape") onOpenChange(false);
  };

  const hasResults = results && CATEGORIES.some((cat) => results[cat.key].length > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-lg">
        {/* Search input */}
        <div className="flex items-center gap-3 border-b border-border/60 px-4 py-3">
          {loading ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
          ) : (
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <Input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Buscar contatos, casos, eventos, documentos…"
            className="h-9 border-0 bg-transparent p-0 text-sm shadow-none focus-visible:ring-0"
          />
          <kbd className="hidden rounded border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline">Esc</kbd>
        </div>

        {/* Results */}
        <div className="max-h-[60vh] overflow-y-auto">
          {!query.trim() || query.trim().length < 2 ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">
              Digite pelo menos 2 caracteres para buscar
            </p>
          ) : !hasResults && !loading ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">
              Nenhum resultado para "{query}"
            </p>
          ) : (
            hasResults && (
              <div className="pb-2">
                {CATEGORIES.map((cat) => {
                  const items = results![cat.key];
                  if (items.length === 0) return null;
                  const Icon = cat.icon;
                  return (
                    <div key={cat.key}>
                      <div className="flex items-center gap-2 px-4 py-2">
                        <Icon className="h-3.5 w-3.5 text-muted-foreground" />
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                          {cat.label}
                        </span>
                      </div>
                      {items.map((r) => {
                        const globalIdx = flat.findIndex((f) => f.id === r.id && f.category === cat.label);
                        const isActive = globalIdx === activeIdx;
                        return (
                          <button
                            key={r.id}
                            className={`flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/60 ${isActive ? "bg-muted/60" : ""}`}
                            onClick={() => handleSelect(r.href)}
                            onMouseEnter={() => setActiveIdx(globalIdx)}
                          >
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-medium">{r.title}</p>
                              {r.subtitle && <p className="truncate text-xs text-muted-foreground">{r.subtitle}</p>}
                            </div>
                            {isActive && <kbd className="shrink-0 rounded border border-border/60 px-1 py-0.5 text-[9px] text-muted-foreground">↵</kbd>}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
