# `apps/api` — NestJS backend

Core REST API for the AI Vertical Platform. Handles auth, multi-tenant data, Google Calendar sync, WhatsApp webhooks, and document storage. Talks to [`apps/ai-service`](../ai-service/) over HTTP whenever an AI agent is invoked.

## Stack

- **NestJS 11** (TypeScript 5.7)
- **Prisma 7** ORM on **PostgreSQL 16** (pgvector extension for embeddings)
- **JWT + Passport** auth
- **Swagger** auto-docs at `/api/docs`
- **AWS S3** / **Cloudinary** for file storage
- **Nodemailer** for transactional email
- **Jest** for unit + integration tests

## Module overview

| Module | What it does |
| --- | --- |
| `auth` | JWT login/signup, password hashing (bcrypt), guards |
| `tenants` | Multi-tenant CRUD, per-tenant slug routing |
| `professionals` | Doctor/professional profiles, calendar OAuth status |
| `events` | Appointments — create, reschedule, cancel, list. TTL pre-reservation. |
| `calendar` | Google Calendar OAuth + bi-directional sync. Token refresh + disconnect detection. |
| `webhooks` | WhatsApp Cloud API ingress. Dedup via externalId. Tenant routing. |
| `documents` | RAG document upload (PDF/DOCX), forwards to ai-service for indexing |
| `conversations` | Persisted chat history per contact |
| `agents` | Bridge to ai-service `/recepcionista/run` and other agent endpoints |
| `student-profiles`, `education` | English-tutor vertical state |
| `studio-projects` | Studio vertical (in development) |

## Setup

```bash
pnpm install
cp .env.example .env  # fill in DATABASE_URL, JWT_SECRET, OPENAI_API_KEY, etc.

# Migrate + seed
npx prisma generate
npx prisma migrate deploy
pnpm exec ts-node prisma/seed.ts

# Run
pnpm start:dev   # http://localhost:3000
```

Swagger UI: `http://localhost:3000/api/docs`

## Testing

```bash
pnpm test                            # all unit tests
pnpm test -- src/events              # just events module
pnpm test -- src/calendar            # just calendar module
pnpm test:cov                        # with coverage
```

Notable spec files:
- [`src/events/events.service.spec.ts`](src/events/events.service.spec.ts) — TTL reservation, conflict detection, no-double-book invariants
- [`src/calendar/google-calendar.service.spec.ts`](src/calendar/google-calendar.service.spec.ts) — OAuth refresh, disconnect stamping
- [`src/calendar/calendar.service.spec.ts`](src/calendar/calendar.service.spec.ts) — bi-directional sync, orphan reconciliation

## Key design decisions

- **TTL pre-reservation** — `Event.status = 'reserved'` rows expire after N minutes. A partial unique index on `(professional_id, starts_at) WHERE status='reserved' OR status='scheduled'` enforces no double-booking under concurrency.
- **Tenant scoping** — every Prisma query passes `tenantId`; never trust the JWT alone for cross-tenant operations.
- **GCal as source of truth for confirmed events** — once an Event is `scheduled` and mirrored to Google Calendar, GCal wins on conflicts. We reconcile orphans (events in GCal but not in our DB) periodically.
- **Calendar disconnect** — when a refresh token fails permanently, we stamp `professional.metadata.googleCalendar.disconnectedAt`. The agent checks this before offering availability for that professional.
