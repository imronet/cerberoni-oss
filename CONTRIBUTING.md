# Contributing to CERBERONI

Thank you for your interest in contributing to CERBERONI.

## Local Setup

Requirements:

- **Node.js 24** (`>=22.18.0 <25`)
- **pnpm** (version pinned in `package.json`)
- A Supabase project with migrations from `server/` applied (for full end-to-end testing)

```bash
pnpm install --frozen-lockfile
cp .env.example .env.local
pnpm dev
```

Fill in at least `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` in `.env.local`. Never point local experiments at a production Supabase project unless you intend to trigger real homelab jobs.

## Branching & Commits

1. Sync `main` via fast-forward and create a dedicated branch (`feat/...`, `fix/...`, `chore/...`, `docs/...`).
2. Use **Conventional Commits** (e.g., `feat(treasury): add export filter`, `fix(cinema): handle empty poster`).
3. Open a Pull Request against `main` for review. Do not commit directly to `main`.

## Validation Suite

Before opening or updating a PR, run the full verification suite:

```bash
pnpm typecheck
pnpm test
pnpm build
```

For Python worker changes under `server/music/` or `server/library/`, also run:

```bash
python -m unittest discover -s server/music -p "test_*.py"
python -m unittest discover -s server/library -p "test_*.py"
```

## Engineering & Privacy Rules

- **Zero secrets or PII:** Never commit `.env` files, API keys, tokens, SSH keys, private LAN/Tailscale IPs, personal domains, real email addresses, or real financial statements/fixtures. Use synthetic placeholders in tests and docs.
- **Strict UTF-8 & zero emojis:** Keep all source code, scripts, SQL, tests, commits, and documentation free of emojis and UTF-8 mojibake.
- **Bilingual parity:** Update both `lib/i18n/es.ts` and `lib/i18n/en.ts` (and matching ES/EN docs) in the same PR when changing user-facing text or behavior.
- **Architecture & guidelines:** See [`AGENTS.md`](AGENTS.md) and [`docs/en/architecture.md`](docs/en/architecture.md) for detailed module boundaries and conventions.
