import { Bell, BotIcon, CheckCheck, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useNotifications } from "@/hooks/useNotifications";
import type { Notification } from "@/services/notificationService";

function relTime(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return "agora";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}min`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "short" });
}

const typeIcon: Record<string, typeof BotIcon> = {
  approval_requested: ShieldAlert,
  agent_completed: BotIcon,
  agent_failed: BotIcon,
};

const typeTone: Record<string, string> = {
  approval_requested: "text-yellow-500",
  agent_completed: "text-green-500",
  agent_failed: "text-destructive",
};

export function NotificationBell() {
  const { notifications, unreadCount, markRead, markAllRead } = useNotifications();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="relative h-9 w-9">
          <Bell className="h-4 w-4" />
          {unreadCount > 0 && (
            <span className="absolute right-1.5 top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-destructive text-[9px] font-bold text-destructive-foreground">
              {unreadCount > 9 ? "9+" : unreadCount}
            </span>
          )}
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="w-80">
        <DropdownMenuLabel className="flex items-center justify-between">
          <span>Notificações</span>
          {unreadCount > 0 && (
            <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-xs text-muted-foreground" onClick={markAllRead}>
              <CheckCheck className="h-3 w-3" />
              Marcar todas
            </Button>
          )}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />

        {notifications.length === 0 && (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground">Nenhuma notificação</p>
        )}

        {notifications.slice(0, 10).map((n) => (
          <NotificationItem key={n.id} n={n} onRead={markRead} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NotificationItem({ n, onRead }: { n: Notification; onRead: (id: string) => void }) {
  const Icon = typeIcon[n.type] ?? Bell;
  const tone = typeTone[n.type] ?? "text-muted-foreground";

  return (
    <DropdownMenuItem
      className={`flex cursor-pointer items-start gap-3 px-3 py-2.5 ${!n.read ? "bg-muted/40" : ""}`}
      onClick={() => !n.read && onRead(n.id)}
    >
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${tone}`} />
      <div className="min-w-0 flex-1">
        <p className={`text-xs font-medium leading-tight ${!n.read ? "text-foreground" : "text-muted-foreground"}`}>
          {n.title}
        </p>
        <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">{n.body}</p>
        <p className="mt-1 text-[10px] text-muted-foreground/60">{relTime(n.createdAt)}</p>
      </div>
      {!n.read && <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />}
    </DropdownMenuItem>
  );
}
