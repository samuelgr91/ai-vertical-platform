import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Building2, ChevronDown, LogOut, Search } from "lucide-react";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Separator } from "@/components/ui/separator";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Badge } from "@/components/ui/badge";
import { authService } from "@/services/authService";
import { NotificationBell } from "./NotificationBell";
import { SearchDialog } from "./SearchDialog";

const verticalLabels: Record<string, string> = {
  healthcare: "Healthcare",
  legal: "Legal",
  accounting: "Accounting",
  real_estate: "Real Estate",
  education: "Education",
};

export function AppHeader() {
  const navigate = useNavigate();
  const [searchOpen, setSearchOpen] = useState(false);
  const session = authService.getSession();
  const initials = session?.user.name
    .split(" ")
    .map((n) => n[0])
    .slice(0, 2)
    .join("")
    .toUpperCase() ?? "U";

  // Cmd+K / Ctrl+K to open search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setSearchOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const handleLogout = () => {
    authService.logout();
    navigate({ to: "/login" });
  };

  return (
    <>
      <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-border/60 bg-background/95 px-4 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <SidebarTrigger className="-ml-1" />
        <Separator orientation="vertical" className="h-5" />

        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-muted">
            <Building2 className="h-3.5 w-3.5 text-muted-foreground" />
          </div>
          <div className="flex flex-col leading-tight">
            <span className="text-sm font-medium text-foreground">{session?.user.tenant.name ?? "—"}</span>
            <span className="text-[10px] text-muted-foreground">
              {session ? verticalLabels[session.user.tenant.vertical] : ""}
            </span>
          </div>
          <Badge variant="outline" className="ml-1 hidden h-5 rounded-full text-[10px] sm:inline-flex">
            {session?.user.tenant.slug}
          </Badge>
        </div>

        {/* Search trigger */}
        <Button
          variant="outline"
          size="sm"
          className="ml-4 hidden h-8 w-48 justify-between gap-2 text-xs text-muted-foreground sm:flex lg:w-64"
          onClick={() => setSearchOpen(true)}
        >
          <span className="flex items-center gap-2">
            <Search className="h-3.5 w-3.5" />
            Buscar…
          </span>
          <kbd className="rounded border border-border/60 px-1 py-0.5 text-[9px]">⌘K</kbd>
        </Button>

        <div className="ml-auto flex items-center gap-2">
          {/* Mobile search icon */}
          <Button variant="ghost" size="icon" className="h-9 w-9 sm:hidden" onClick={() => setSearchOpen(true)}>
            <Search className="h-4 w-4" />
          </Button>
          <NotificationBell />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="h-9 gap-2 px-2">
                <Avatar className="h-7 w-7">
                  <AvatarFallback className="bg-foreground text-xs text-background">{initials}</AvatarFallback>
                </Avatar>
                <div className="hidden flex-col items-start leading-tight md:flex">
                  <span className="text-xs font-medium">{session?.user.name}</span>
                  <span className="text-[10px] text-muted-foreground">{session?.user.role}</span>
                </div>
                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel>
                <div className="flex flex-col">
                  <span className="text-sm">{session?.user.name}</span>
                  <span className="text-xs font-normal text-muted-foreground">{session?.user.email}</span>
                </div>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={handleLogout} className="text-destructive focus:text-destructive">
                <LogOut className="mr-2 h-4 w-4" />
                Sair
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      <SearchDialog open={searchOpen} onOpenChange={setSearchOpen} />
    </>
  );
}
