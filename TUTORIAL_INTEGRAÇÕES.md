# Tutorial de Integrações — AI Vertical Platform

> **Status do código:** tudo implementado e compilando. O que falta é apenas preencher credenciais e testar.

---

## 1. Fix aplicado nesta sessão

O arquivo HTTP-only `apps/api/.env.api` usa `STORAGE_TYPE=local`, que é o nome lido pelo código. O worker não recebe credenciais de storage ou SMTP.

---

## 2. Cloudflare R2 — Storage em nuvem (gratuito: 10 GB, sem custo de egresso)

### Por que R2?
- Grátis até 10 GB armazenados e 1 milhão de operações/mês
- Compatível com S3 (já integrado no código)
- Sem custo de "egresso" (download ilimitado)

### Passo a passo para obter credenciais

1. Acesse [cloudflare.com](https://cloudflare.com) → faça login ou crie conta gratuita
2. No menu lateral esquerdo, clique em **R2 Object Storage**
3. Clique em **Create bucket**
   - Nome: `ai-vertical-uploads` (ou o que preferir)
   - Location: automático
4. Após criar, dentro do bucket vá em **Settings** → **Public access** → **Allow Access** → confirme
   - Isso gera uma URL pública como `https://pub-HASH.r2.dev` → guarde essa URL
5. No menu superior da conta, clique no ícone de conta → **R2 Object Storage** → **Manage R2 API Tokens**
6. Clique em **Create API Token**
   - Permissions: **Object Read & Write**
   - Specify bucket: selecione seu bucket
   - Gera: **Access Key ID** e **Secret Access Key** → copie agora, não aparecem novamente
7. Ainda na tela de tokens, copie o **Account ID** (aparece no topo da página)

### Preencher no `apps/api/.env.api`

```env
STORAGE_TYPE=r2
R2_ENDPOINT=https://<Account-ID>.r2.cloudflarestorage.com
R2_ACCESS_KEY_ID=<Access Key ID>
R2_SECRET_ACCESS_KEY=<Secret Access Key>
R2_BUCKET=ai-vertical-uploads
R2_PUBLIC_URL=https://pub-<HASH>.r2.dev
```

### Teste
1. Suba um documento no app (Documents ou qualquer upload)
2. No log do API deve aparecer: `Storage: Cloudflare R2 (bucket: ai-vertical-uploads)`
3. A URL pública do arquivo deve começar com `https://pub-xxx.r2.dev/...`

---

## 3. Email — Convite de equipe com senha (gratuito)

### Opção A — Gmail (500 e-mails/dia, mais simples)

1. Entre na conta Google que vai usar
2. Vá em **Conta Google** → **Segurança** → **Verificação em duas etapas** → ative se ainda não estiver
3. Ainda em Segurança, role até **Senhas de app** → clique → escolha "E-mail" → **Criar**
4. Copie a senha gerada (16 caracteres sem espaços)

```env
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=seuemail@gmail.com
SMTP_PASS=abcd efgh ijkl mnop   # senha do app (sem espaços)
SMTP_FROM="AI Vertical Platform <seuemail@gmail.com>"
```

### Opção B — Resend (recomendada: 3.000 e-mails/mês, 100/dia, sem configurar DKIM manual)

1. Crie conta em [resend.com](https://resend.com) (gratuito)
2. No dashboard, vá em **API Keys** → **Create API Key** → copie a chave
3. (Opcional para produção) Em **Domains** → adicione seu domínio e configure os registros DNS
4. Para testes, pode usar domínio `onboarding@resend.dev` → não precisa verificar nada

```env
SMTP_HOST=smtp.resend.com
SMTP_PORT=587
SMTP_USER=resend
SMTP_PASS=re_xxxxxxxxxxxx   # sua API key do Resend
SMTP_FROM="AI Vertical Platform <onboarding@resend.dev>"
```

### Comportamento sem configurar SMTP
Se `SMTP_HOST` estiver vazio (como está agora), o sistema **não trava** — o convite funciona normalmente e a senha temporária aparece na resposta da API / tela do admin. O e-mail simplesmente não é enviado.

### Teste
1. Em **Settings → Equipe**, convide um novo membro
2. O log do API deve mostrar `Mail sent to <email>` ou `SMTP not configured — skipping`
3. O membro convidado deve receber e-mail com credenciais (se SMTP configurado)

---

## 4. WhatsApp Business Cloud API (gratuito para testes)

### Pré-requisitos
- Conta Meta for Developers (developers.facebook.com)
- Número de telefone que **não** esteja cadastrado em nenhuma conta WhatsApp pessoal
- HTTPS público para o webhook (ver seção "Expor localhost" abaixo)

### Passo a passo

#### 4.1 — Criar App Meta
1. Acesse [developers.facebook.com](https://developers.facebook.com) → **My Apps** → **Create App**
2. Tipo: **Business** → Next
3. Preencha nome do app, e-mail de contato, Business Account → **Create App**

#### 4.2 — Adicionar produto WhatsApp
1. No dashboard do app, em **Add Products** → encontre **WhatsApp** → **Set Up**
2. Selecione ou crie uma **WhatsApp Business Account (WABA)**
3. Na tela "Getting Started" você verá:
   - **Phone Number ID** — anote
   - **WhatsApp Business Account ID (WABA ID)** — anote
   - **Temporary access token** (válido 24h para testes) — copie

#### 4.3 — Configurar no app
1. Em **Meta Developers → App settings → Basic**, copie o **App Secret**
   para `WHATSAPP_APP_SECRET` em `apps/api/.env.api`. Não o envie ao
   frontend, worker ou banco.
2. Acesse o app → **Settings → Tenant** → seção **Integração WhatsApp**
3. Preencha:
   - Phone Number ID
   - WABA ID
   - API Token (o token temporário ou permanente)
   - Verify Token: qualquer string secreta sua (ex: `meu-token-2024`) — você escolhe
4. Anote o **Verify Token** que você escolheu
5. Copie a **URL do Webhook** exibida na tela (formato: `https://seudominio.com/api/webhooks/whatsapp/<slug>`)

#### 4.4 — Expor localhost para testes (ngrok)
Para que a Meta consiga chamar seu webhook local:

```bash
# Instalar ngrok (https://ngrok.com — gratuito)
ngrok http 3000

# Anote a URL gerada, ex: https://abc123.ngrok.io
# Webhook completo: https://abc123.ngrok.io/api/webhooks/whatsapp/<seu-slug>
```

#### 4.5 — Configurar Webhook na Meta
1. No painel do app Meta → **WhatsApp** → **Configuration**
2. Em **Webhook** → **Edit**:
   - Callback URL: sua URL pública + `/api/webhooks/whatsapp/<slug>`
   - Verify Token: o mesmo string que você digitou no app
3. Clique **Verify and Save** — a Meta faz GET no seu endpoint com challenge
4. Em **Webhook Fields** → ative `messages` → **Subscribe**

#### 4.6 — Token permanente (para produção)
O token temporário expira em 24h. Para token permanente:
1. No painel da empresa Meta → **System Users** → **Add** → tipo Admin
2. Gere token para o System User com permissão `whatsapp_business_messaging`

### Teste
1. Envie mensagem WhatsApp para o número de teste
2. No Inbox do app, a conversa deve aparecer com canal "WhatsApp"
3. O contato é criado automaticamente se não existir

---

## 5. Verificação de latência dos agentes

Nenhuma ação necessária da sua parte — o campo `latencyMs` já está sendo salvo automaticamente a cada execução de agente. Para verificar:

1. Acesse **Agents** → selecione um agente → dispare uma execução
2. No histórico de execuções, a coluna **Latência** deve mostrar o tempo em ms
3. No **Dashboard** → gráficos de performance já usam esse campo

---

## Resumo — o que fazer agora

| Funcionalidade | Status | Próximo passo |
|---|---|---|
| latencyMs | ✅ Funcionando | Nenhum |
| Storage local | ✅ Funcionando | Nenhum (padrão) |
| Storage R2 | ⚙️ Código pronto | Criar conta R2 + preencher `apps/api/.env.api` |
| Email de convite | ⚙️ Código pronto | Configurar SMTP no `apps/api/.env.api` |
| WhatsApp webhook | ⚙️ Código pronto | Criar app Meta + configurar settings |

**Ordem recomendada:** Storage R2 → Email (Resend, mais rápido) → WhatsApp (requer mais setup)
