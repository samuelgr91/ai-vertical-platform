import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  BarChart2,
  Bot,
  CalendarDays,
  CheckSquare,
  FileText,
  GraduationCap,
  Inbox,
  LayoutDashboard,
  LayoutGrid,
  LogOut,
  MessageSquare,
  Search,
  Settings,
  Sparkles,
  Stethoscope,
  Upload,
  Video,
  UserCog,
  Users,
  Briefcase,
  ShieldCheck,
  Library,
  Activity,
} from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { authService } from "@/services/authService";

const main = [
  { title: "Dashboard", url: "/dashboard", icon: LayoutDashboard },
  { title: "Operações", url: "/operations", icon: Activity },
  { title: "Inbox", url: "/inbox", icon: Inbox },
  { title: "Contatos", url: "/contacts", icon: Users },
  { title: "Casos", url: "/cases", icon: Briefcase },
  { title: "Agenda", url: "/events", icon: CalendarDays },
];

const copiloto = [
  { title: "Copiloto", url: "/copiloto", icon: Stethoscope },
  { title: "Marketplace", url: "/marketplace", icon: LayoutGrid },
];

const knowledge = [
  { title: "Documentos", url: "/documents", icon: FileText },
  { title: "Upload", url: "/documents/upload", icon: Upload },
  { title: "Base de conhecimento", url: "/knowledge", icon: Search },
];

const ai = [
  { title: "Chat com IA", url: "/chat", icon: MessageSquare },
  { title: "Agentes", url: "/agents", icon: Bot },
  { title: "Aprovações", url: "/approvals", icon: CheckSquare },
];

const settings = [
  { title: "Relatórios", url: "/reports", icon: BarChart2 },
  { title: "Tenant", url: "/settings/tenant", icon: Settings },
  { title: "Vertical Pack", url: "/settings/vertical", icon: Sparkles },
  { title: "Equipe", url: "/settings/team", icon: UserCog },
];

const ingles = [
  { title: "Tutor de Inglês", url: "/ingles", icon: GraduationCap },
  { title: "Studio TikTok", url: "/ingles/studio", icon: Video },
];

const admin = [{ title: "Base Médica", url: "/admin/shared-docs", icon: Library }];

export function AppSidebar() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();

  const handleLogout = () => {
    authService.logout();
    navigate({ to: "/login" });
  };

  const isActive = (url: string) => pathname === url || pathname.startsWith(url + "/");

  const renderGroup = (
    label: string,
    items: { title: string; url: string; icon: typeof LayoutDashboard }[],
  ) => (
    <SidebarGroup>
      <SidebarGroupLabel className="text-[10px] font-semibold uppercase tracking-wider text-sidebar-foreground/60">
        {label}
      </SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <SidebarMenuItem key={item.url}>
              <SidebarMenuButton asChild isActive={isActive(item.url)}>
                <Link to={item.url} className="flex items-center gap-2">
                  <item.icon className="h-4 w-4" />
                  <span>{item.title}</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader className="border-b border-sidebar-border/60">
        <div className="flex items-center gap-2 px-2 py-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-foreground text-background">
            <Sparkles className="h-4 w-4" />
          </div>
          <div className="flex flex-col leading-tight">
            <span className="text-sm font-semibold tracking-tight">AI Vertical</span>
            <span className="text-[10px] text-sidebar-foreground/60">Platform</span>
          </div>
        </div>
      </SidebarHeader>

      <SidebarContent>
        {renderGroup("Clínica IA", copiloto)}
        {renderGroup("Inglês", ingles)}
        {renderGroup("Operação", main)}
        {renderGroup("Conhecimento", knowledge)}
        {renderGroup("IA", ai)}
        {renderGroup("Configurações", settings)}
        {renderGroup("Admin", admin)}
      </SidebarContent>

      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={handleLogout}>
              <LogOut className="h-4 w-4" />
              <span>Sair</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
