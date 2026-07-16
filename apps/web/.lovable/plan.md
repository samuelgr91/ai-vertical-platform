
# Frontend AI Vertical Platform — SaaS multi-tenant (apenas frontend, mocks + services prontos pra API)

Stack do template: React 19 + TypeScript + TailwindCSS v4 + shadcn/ui + TanStack Router/Start. Sem backend real, sem Supabase, sem chamadas a IA — apenas mocks com latência simulada por trás de **services centralizados** que amanhã apontam pra `VITE_API_URL`.

## Arquitetura de dados

Toda tela consome dados via service. Service tem flag `USE_MOCKS`:
- `true` (agora): retorna mocks com `mockDelay()` pra estados de loading serem reais.
- `false` (depois): chama `apiFetch()` em `${VITE_API_URL}${path}` com Bearer token.

Trocar fonte de dados = uma linha. Componentes não mudam.

`.env`:
```
VITE_API_URL=http://localhost:3000/api
```

## Estrutura de arquivos

```text
src/
├── services/
│   ├── api.ts              # fetch wrapper + ApiError + mockDelay + USE_MOCKS
│   ├── authService.ts      # login, logout, getSession (localStorage)
│   ├── contactService.ts   # list, get, create
│   ├── caseService.ts      # list (casos/atendimentos)
│   ├── documentService.ts  # list, upload, search (RAG)
│   ├── chatService.ts      # threads, mensagens, enviar
│   ├── agentService.ts     # list, update
│   ├── approvalService.ts  # list, decide
│   ├── tenantService.ts    # settings + listPacks (vertical packs)
│   └── dashboardService.ts # métricas + atividade recente
│
├── components/
│   ├── layout/
│   │   ├── AppSidebar.tsx     # navegação (Tenants > seções)
│   │   ├── AppHeader.tsx      # tenant atual + user menu
│   │   └── TenantBadge.tsx
│   └── shared/
│       ├── MetricCard.tsx     # card de métrica reutilizável
│       ├── LoadingState.tsx   # skeleton + spinner
│       ├── EmptyState.tsx     # ícone + título + ação
│       ├── ErrorState.tsx     # mensagem + retry
│       ├── PageHeader.tsx     # título + descrição + ações
│       └── StatusBadge.tsx
│
├── hooks/
│   └── useAsync.ts            # wrapper { data, loading, error, refetch }
│
├── routes/
│   ├── __root.tsx             # já existe — ajustar provider
│   ├── index.tsx              # redireciona pra /login ou /dashboard
│   ├── login.tsx              # tela de Login (pública)
│   ├── _app.tsx               # layout autenticado (sidebar + header + Outlet)
│   ├── _app.dashboard.tsx
│   ├── _app.contacts.tsx
│   ├── _app.cases.tsx
│   ├── _app.documents.tsx
│   ├── _app.documents.upload.tsx
│   ├── _app.knowledge.tsx
│   ├── _app.chat.tsx
│   ├── _app.agents.tsx
│   ├── _app.approvals.tsx
│   ├── _app.settings.tenant.tsx
│   └── _app.settings.vertical.tsx
```

`_app.tsx` é layout pathless: faz check em `localStorage` via `authService.getSession()` e redireciona pra `/login` se vazio. **Não é auth real**, só guarda da UI.

## Telas (12)

1. **Login** — form email/senha, qualquer credencial loga (mock). Logo + tagline da plataforma. Estado de loading no submit.
2. **Dashboard** — 6 MetricCards (contatos, casos abertos, documentos indexados, conversas 24h, aprovações pendentes, custo IA), card de taxa de sucesso/latência, feed de atividade recente.
3. **Contatos** — tabela com busca, tags, último contato. Botão "Novo contato" (dialog). Empty state se filtro vazio.
4. **Casos/Atendimentos** — tabela kanban-like agrupada por status (open / in_progress / waiting / closed). Badges de prioridade.
5. **Documentos** — lista com status de indexação (processing/indexed/failed), tipo, tamanho, chunks. Botão "Enviar documento" → `/documents/upload`.
6. **Upload de documentos** — dropzone (drag & drop), preview da fila, progresso fake. Após "upload", aparece em `processing` na lista.
7. **Base de conhecimento** — input de busca + resultados com snippet + score + link pro documento. Estado vazio inicial: "Faça uma pergunta pra testar o RAG".
8. **Chat com IA** — lista de threads à esquerda (selecionável), conversa à direita com bolhas user/assistant, fontes citadas em chip clicável, composer fixo embaixo, indicador "digitando…" enquanto mock responde.
9. **Agentes** — grid de cards: nome, tipo, status (ativo/pausado), runs 24h, success rate, tools permitidas, ações proibidas, switch on/off (chama `agentService.update`).
10. **Aprovações humanas** — lista de pendências com preview da resposta, motivo, agente, contato. Botões Aprovar/Rejeitar (chama `approvalService.decide`). Tabs: Pendente / Histórico.
11. **Configurações do tenant** — form: nome, tom de voz, horários, threshold de aprovação, switches de canais (WhatsApp/email/calendar). Save chama `tenantService.updateSettings`.
12. **Configurações do vertical pack** — cards dos 5 packs (healthcare / legal / accounting / real_estate / education) com agentes, tipos de documentos, regras de segurança. Botão "Ativar pack" no card.

## Componentes obrigatórios em toda tela

- **Loading**: skeleton ou spinner via `<LoadingState />`.
- **Empty**: `<EmptyState />` com ícone Lucide + título + descrição + CTA.
- **Erro**: `<ErrorState />` com mensagem + botão "Tentar novamente" que chama `refetch()`.
- **Métricas**: `<MetricCard label value delta icon />` reutilizável.

Hook `useAsync(fn)` retorna `{ data, loading, error, refetch }` — toda página usa esse padrão.

## Design

- shadcn/ui em cima dos tokens já existentes (`src/styles.css`) em oklch.
- Sidebar usando o componente shadcn `Sidebar` (já presente). Collapsible icon-only.
- Header com seletor de tenant (mock fixo no MVP), avatar do usuário, logout.
- Visual SaaS premium: muito whitespace, tipografia confiante, cards com `rounded-xl` e `shadow-sm`, badges sutis, sem gradientes berrantes.
- Responsivo: sidebar vira sheet em mobile, tabelas com scroll horizontal, grids `md:grid-cols-2 lg:grid-cols-3`.
- Ícones Lucide.

## Regras de segurança respeitadas

- Nenhuma chave secreta no frontend.
- Nenhuma chamada direta a provedores de IA. Tudo passa por `chatService` que (no futuro) chama backend próprio.
- `apiFetch` envia `Authorization: Bearer <token>` quando há token no `localStorage`. Token mock no MVP.
- `USE_MOCKS = true` claramente sinalizado.

## Fora de escopo (deixa explícito)

- Sem backend, sem banco, sem Supabase.
- Sem auth real (Google, etc.).
- Sem streaming de IA real, sem WebSocket, sem realtime.
- Sem upload real pra storage (apenas simulado).
- Sem testes automatizados (não pedido).

## Validação antes de finalizar

- Cada rota renderiza sem erro com mocks.
- Loading/empty/error visíveis (basta apagar mock no service pra testar empty).
- Sidebar navega entre todas as 11 telas internas + logout volta pra `/login`.
- Build limpa (sem erros TS).

Se aprovar, mude pra **build mode** que eu já escrevo tudo em uma leva (services + componentes shared + layout + 12 rotas).
