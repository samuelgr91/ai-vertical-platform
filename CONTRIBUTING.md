# Contributing

Thanks for the interest. This is a personal project in active development, but PRs and issues are welcome.

## Development setup

See [README.md → Quick start](README.md#quick-start).

## Branching & commits

- Base off `main`.
- Branch names: `feat/<area>-<short>`, `fix/<area>-<short>`, `chore/...`, `docs/...`.
- Commit messages follow a loose Conventional Commits style: `feat(api): ...`, `fix(agent): ...`, `chore(deps): ...`.
- Keep commits focused — one logical change per commit.

## Before opening a PR

```bash
# Backend
pnpm --filter api test
pnpm --filter api lint

# Agent (with the stack running)
cd apps/ai-service && python tests/test_agent_e2e.py
```

PR description should explain **why** the change is needed (the what is visible in the diff). Include a short test plan.

## Code style

- TypeScript: ESLint + Prettier (`pnpm --filter api lint`, `pnpm --filter web lint`).
- Python: PEP 8; type hints required on public functions.
- No comments that just restate what the code does — keep comments to *why* / non-obvious invariants.

## Reporting bugs

Open a GitHub issue with reproduction steps. For security issues, see [SECURITY.md](SECURITY.md) instead.
