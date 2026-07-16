import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

type Tone = "neutral" | "success" | "warning" | "danger" | "info";

const tones: Record<Tone, string> = {
  neutral: "bg-muted text-muted-foreground border-transparent",
  success: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/20",
  warning: "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20",
  danger: "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/20",
  info: "bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/20",
};

export function StatusBadge({ label, tone = "neutral", className }: { label: string; tone?: Tone; className?: string }) {
  return (
    <Badge variant="outline" className={cn("rounded-full border px-2 py-0.5 text-xs font-medium", tones[tone], className)}>
      {label}
    </Badge>
  );
}
