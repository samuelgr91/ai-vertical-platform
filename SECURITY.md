# Security Policy

## Reporting a vulnerability

If you find a security issue in this repository, please **do not open a public GitHub issue**. Instead, email the maintainer at **samuzon13@gmail.com** with:

- A description of the vulnerability and its impact.
- Steps to reproduce (a minimal proof-of-concept is ideal).
- Any suggested mitigation.

You'll get an acknowledgement within 72 hours and a fix timeline as soon as the issue is triaged.

## Scope

In scope:
- Authentication / authorization bypass on `apps/api`.
- Cross-tenant data leakage (Prisma queries, RAG retrieval, calendar access).
- Secret exposure via API responses or logs.
- Prompt injection / jailbreaks that cause the agent to leak other patients' data, override tenant guardrails, or execute unintended tool calls.

Out of scope:
- Issues that require physical access to a deployed instance.
- Self-XSS in the admin dashboard with no privilege escalation.
- Findings only reproducible against outdated dependencies (please open a regular PR upgrading them).

## Secrets handling

- All credentials load from environment variables; `.env*` files are gitignored.
- `.env.example` files document required variables but never contain real values.
- If you find a secret committed to the repository (in any branch or historical commit), email immediately so it can be rotated before the report is acknowledged publicly.
