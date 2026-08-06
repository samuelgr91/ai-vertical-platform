# Environment configuration ownership

Real environment files are ignored by Git. Never copy their contents into an
issue, log, test fixture, commit or chat. Deployment environments should inject
the same variables through a secret manager rather than files.

| File / store | Owner | Contents |
| --- | --- | --- |
| `.env` | legacy local orchestration | compatibility only; new runtime secrets must not be added here |
| `apps/api/.env` | Core API + queue worker | database, Redis, AI URL, internal token, queue/lock/worker settings |
| `apps/api/.env.api` | Core HTTP API only | JWT, HTTP ingress controls and Meta App Secret |
| `apps/ai-service/.env` | FastAPI/LangGraph only | OpenAI, models, Core API URL, database and internal token |
| `apps/web/.env` | browser build only | public `VITE_*` values; never server secrets |
| PostgreSQL tenant metadata | one tenant | WhatsApp Phone Number ID, outbound API token and GET verify token |

## NestJS precedence

The HTTP API loads `.env.api` first and then `.env`; an injected process
environment has higher precedence than both. The standalone worker loads only
`.env`. Consequently the worker cannot read `WHATSAPP_APP_SECRET` from a local
file even though it shares the same compiled package.

Prisma CLI, seed and maintenance scripts read `apps/api/.env`, matching both
runtime processes. They no longer import `../../.env` as a hidden side effect.

## WhatsApp credentials are different

- `WHATSAPP_APP_SECRET`: application-level secret used only to verify signed
  webhook POST requests. Local owner: `apps/api/.env.api`.
- `whatsappConfig.verifyToken`: tenant-level challenge token used by the GET
  subscription handshake. Owner: PostgreSQL tenant metadata.
- `whatsappConfig.apiToken`: tenant-level outbound Graph API token. Owner:
  PostgreSQL tenant metadata.
- `whatsappConfig.phoneNumberId`: tenant-level sender identifier. Owner:
  PostgreSQL tenant metadata.

An access token or verify token must never be substituted for the App Secret.

## Local setup

```bash
cp apps/api/.env.example apps/api/.env
cp apps/api/.env.api.example apps/api/.env.api
cp apps/ai-service/.env.example apps/ai-service/.env
```

Fill real values locally, start API and worker as separate processes, and use
`pnpm verify:stack` to confirm readiness. Only the API process should fail
startup when the Meta App Secret is absent.

## Google Calendar runtime ownership

- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REDIRECT_URI` belong
  to the Core API/worker environment and must come from the local secret file
  or deployment secret manager.
- `GOOGLE_CALENDAR_WEBHOOK_URL` is a public HTTPS URL ending in
  `/calendar/google/notifications`; locally it may point to ngrok. It contains
  no channel token.
- OAuth access/refresh tokens remain tenant/professional scoped in PostgreSQL
  metadata for backward compatibility. Connection, sync-token, watch-token
  hash and lease metadata live in dedicated tables. Plain watch tokens are
  never persisted or logged.
- `GOOGLE_CALENDAR_SYNC_FALLBACK_MS=60000` is the fallback poll interval. The
  operational propagation objective is 30 seconds when push is healthy; it is
  not a provider SLA and does not replace the live availability check made at
  booking time.
