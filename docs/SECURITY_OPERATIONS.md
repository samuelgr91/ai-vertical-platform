# Security operations

This document covers the runtime security controls introduced at the public
WhatsApp ingress and at the Core API ↔ AI Service boundary.

## Required secrets

| Variable                 | Present in                            | Purpose                                                             |
| ------------------------ | ------------------------------------- | ------------------------------------------------------------------- |
| `WHATSAPP_APP_SECRET`    | Core API HTTP process only (`apps/api/.env.api` locally) | Validates Meta's `X-Hub-Signature-256` over the exact request bytes |
| `INTERNAL_SERVICE_TOKEN` | Core API, queue worker and AI Service | Authenticates both directions of service-to-service HTTP            |
| `JWT_SECRET`             | Core API only                         | Signs and validates operator sessions                               |
| `OPENAI_API_KEY`         | AI Service only                       | Calls OpenAI; never belongs in the browser or Core API              |

Use independent random values for development, staging and production. Keep
real values in the deployment platform's secret store. `.env` is only for
local development and must never be committed. The example values committed
to this repository are intentionally unusable placeholders.

Local ownership is explicit: `apps/api/.env` is shared by the HTTP API and
queue worker, while `apps/api/.env.api` is loaded only by the HTTP process.
The AI Service and browser use their own app-local files. See
[`ENVIRONMENT.md`](ENVIRONMENT.md) for precedence and the complete inventory.

The Meta App Secret is different from:

- `whatsappConfig.verifyToken`, used only by the GET challenge;
- `whatsappConfig.apiToken`, used by the worker when sending through Meta.

## Webhook verification and abuse controls

`POST /api/webhooks/whatsapp/:tenantSlug` is accepted only when:

1. the JSON body is within `WEBHOOK_MAX_BODY_BYTES`;
2. `X-Hub-Signature-256` is a valid HMAC-SHA256 for the exact raw body;
3. the per-tenant/source Redis counter is within
   `WEBHOOK_RATE_LIMIT_MAX` for `WEBHOOK_RATE_LIMIT_WINDOW_MS`.

Signature failure returns `401` and performs no database write or enqueue.
Rate-limit exhaustion returns `429`. Redis failure returns `503`; ingress does
not bypass the control. The GET verification challenge remains synchronous and
uses the tenant's verification token.

For local Meta testing, expose the Core API URL (for example through ngrok) and
configure Meta with:

```text
https://<public-host>/api/webhooks/whatsapp/<tenant-slug>
```

The locally running API must receive the same Meta App Secret configured for
that Meta application.

## Internal authentication

Every AI Service route except `GET /health` requires:

```http
X-Internal-Token: <INTERNAL_SERVICE_TOKEN>
```

The AI Service uses the same credential plus `X-Tenant-Id` when calling the
Core API. Tokens are compared in constant time. Invalid credentials return
`401`; they are never interpreted as an absent conversation or a business
failure.

Both services fail startup when `INTERNAL_SERVICE_TOKEN` is absent or shorter
than 32 characters. The Core HTTP process also fails startup without
`WHATSAPP_APP_SECRET`. The worker deliberately does not receive the Meta secret.
With `NODE_ENV=production`, documented example placeholders are rejected even
when their length would otherwise satisfy the minimum.

## Rotation and revocation

The current contract accepts one active value per secret. Rotate in a short,
controlled maintenance window:

1. stop new webhook ingress and let active worker jobs finish;
2. replace `INTERNAL_SERVICE_TOKEN` in the Core API, worker and AI Service;
3. restart the AI Service, worker and Core API;
4. verify `/health`, then a controlled authenticated agent request;
5. resume ingress and revoke/remove the old value from every secret store.

To rotate the Meta App Secret, update the deployment secret and Meta
application configuration as one controlled change, restart only the Core API,
then send a signed test webhook. Requests signed with the old value must return
`401`.

If compromise is suspected, disable inbound processing, revoke the affected
provider/API token at its issuer, rotate the secret, restart the scoped
processes and review sanitized processing/audit records. Do not paste secrets,
full webhook bodies or patient content into tickets or logs.

## Logging rules

Authentication failures log no credential. Core API to AI Service failures,
document indexing failures and OAuth callback failures record only bounded
status/error codes; Axios request objects and headers are not logged there.
Webhook payloads, signatures, Meta tokens, Redis credentials, prompts and
clinical text must not be emitted by ingress/security code.

Retention, encrypted backups and restore drills are covered in
[`DATA_PROTECTION.md`](DATA_PROTECTION.md). Repository tests do not by
themselves prove an environment's LGPD policy, RPO, RTO or secret-manager
configuration.

## Dependency and supply-chain gate

The JavaScript workspace is installed only with the pinned pnpm version and
`--frozen-lockfile`. CI also runs `pnpm audit` and rejects any known advisory,
including development dependencies.

`minimatch@3.1.5` is still required transitively by the Nest/Jest toolchain.
The repository patch in `patches/minimatch@3.1.5.patch` only adapts its
CommonJS import to the safe `brace-expansion@5.0.9` export; it does not alter
glob matching. Keep the patch until every upstream consumer supports a current
`minimatch`, then remove it and prove `pnpm audit`, both lints, both builds and
all tests again. Do not replace this with an audit-ignore entry.
