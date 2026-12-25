# Dusk — Intent Architecture

## What This Project Is

Dusk turns architectural intent into code that can be checked. Three layers:
1. **Intents** — structured YAML clauses (subject, predicate, object) under `.ia/intents/`, authored through a dialog
2. **Pipeline** — agents draft code one intent at a time; every statement is decorated with the intent it serves; a mechanical gate refuses undecorated writes
3. **Verifier** — an independent, memoryless model call judges each claim; tests and project checks run before an atomic commit

The core problem: specs are subjective, don't compose, and aren't verifiable. This system solves all three.

RFCs: `docs/rfcs/001-mvp-rfc/` (v9 proposal, roadmap, implementation plan). Current behaviour: `openspec/specs/`.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Language | TypeScript (strict, ES2022, ESM) |
| Monorepo | pnpm workspaces + Turborepo |
| API | Express + tRPC v11 + Zod |
| Database | PostgreSQL 16 via Drizzle ORM (platform app only; the `dusk` CLI uses no database) |
| Web | React 19 + Vite 6 + Tailwind CSS 4 + React Router 7 |
| Auth | Auth0 (web: @auth0/auth0-react, mobile: expo-auth-session PKCE, API: jose JWKS) |
| Mobile | Expo 54 + React Native + Expo Router v6 |
| Real-time | tRPC WebSocket subscriptions + PostgreSQL LISTEN/NOTIFY |
| Jobs | pg-boss |
| Logging | pino + pino-http |
| Testing | Vitest (colocated, mock-first) |
| Validation | Zod everywhere (source of truth for types) |
| Deploy | Self-hosted k3s, Docker, GitHub Actions CI/CD |

## Engineering Philosophy

- **Simple over complex** — Fowler + Hickey mindset. Three similar lines > premature abstraction.
- **Build for RIGHT** — not for convenience, cost, or resource constraints. Land the plane.
- **Spec-driven ALWAYS** — every feature starts from a spec via OpenSpec (`openspec/`)
- **Test-driven where possible** — Vitest, London School TDD (mock-first) for new code
- **Honest over flattering** — no blended metrics, no silent overrides, no vanity numbers
- **No silent behavior** — surface conflicts, truncations, staleness explicitly

## Monorepo Structure

```
dusk/
├── packages/
│   ├── api/              # Express + tRPC server (EXISTING — production-ready)
│   │                     # Also hosts: read-only intent registry and metrics routes
│   ├── web/              # React 19 SPA (EXISTING — production-ready)
│   │                     # Also hosts: registry, adherence and metrics views
│   ├── shared/           # Zod schemas + inferred types (EXISTING — pure leaf)
│   ├── hooks/            # tRPC React Query hooks + real-time sync (EXISTING)
│   ├── mobile/           # Expo app (EXISTING)
│   │
│   ├── core/
│   │   ├── schema/       # Zod schemas for Intent, Verdict, trailers, config, errors. Pure leaf like shared.
│   │   ├── parser/       # Read/write intent.yaml losslessly
│   │   ├── decoration/   # Scan @intent markers (TS/JS, SQL, .intent sidecars, directory claims)
│   │   ├── graph/        # Intent tree, relates_to graph, cycle detection
│   │   └── index/        # Derived index over claims; static analysis
│   │
│   ├── runtime/          # The pipeline, one package per concern:
│   │                     # author, decomposer, orchestrator, worktree, short-cycle, long-cycle,
│   │                     # test-runner, commit, merge, conflict-resolver, recovery-ladder,
│   │                     # livelock-detection, cancel, implement-checkpoint, memory, skills,
│   │                     # tool-scope, observability, verifier, benchmark (measurement + POC audit)
│   │
│   ├── delivery/
│   │   ├── mcp-server/   # The dusk_* MCP tools
│   │   └── pre-tool-use/ # The write gate (Claude Code PreToolUse hook)
│   │
│   ├── intents/          # Canonical intent library
│   ├── fixtures/         # Seeded violations, worked example
│   ├── test-harness/     # Shared test doubles
│   └── cli/              # The `dusk` command, its role/skill assets, and the release bundle
│
├── docs/rfcs/            # RFCs — source of truth for system design
├── openspec/             # OpenSpec workflow artifacts
├── .praxis/              # Feature guides (24+ docs on established patterns)
├── scripts/              # init.sh, create-auth0-app.sh, build-device.sh
├── .github/workflows/    # CI + deploy (api, web, infra, mobile)
├── .k8s/                 # Kubernetes manifests (api, web, postgres)
└── envs/                 # Environment templates
```

**Platform distribution:** registry, authoring and dashboard features belong in the existing `api`, `web` and `shared` packages, not in a separate `packages/platform/`. v1 ships read-only skeletons.

## Platform Package Dependency Graph

```
shared  ──→  api
shared  ·⊦→  hooks  ──→  web
api     ·⊦→  hooks  ──→  mobile
shared  ──→  mobile

──→  = runtime dependency
·⊦→  = type-only devDependency
```

`api` exports `AppRouter` types via `@dusk/api/client` subpath. `hooks` imports from this for tRPC typing.

## Key Data Entities

| Entity | Format | Lifecycle | Location |
|--------|--------|-----------|----------|
| Intent | intent.yaml | Authored through `dusk author`, version-controlled | `.ia/intents/<path>/` |
| Decoration | `@intent…` comments, `.intent` sidecars | Written with the code, version-controlled | next to the code |
| Commit trailers | git trailers | Written by the pipeline | git history |
| Trace stream | traces.jsonl | System-maintained, gitignored | `.ia/observability/` |
| Run state | JSON, YAML, Markdown | System-maintained, gitignored | `.ia/runtime/` |

## Constraint Model

- **Obligation levels:** `must` (defect) > `should` (warning) > `may` (option)
- **Channels:** `mechanical` checks (gate, structural clauses, tests, project checks) vs `semantic` judgement (the Verifier; variable accuracy)
- Reporting ALWAYS separates mechanical and semantic — never blend them
- A missing or degraded model answer is `no_verdict`, never a pass and never a fail

## Status

Phases 1–5 of the v9 plan are archived under `openspec/changes/archive/`. Phase 6, a greenfield application built only through Dusk, is `openspec/changes/phase-6-greenfield-poc/`. Deferred work is listed in RFC Ch. 8.

## Behavioral Rules (Always Enforced)

- Do what has been asked; nothing more, nothing less
- NEVER create files unless they're absolutely necessary for achieving your goal
- ALWAYS prefer editing an existing file to creating a new one
- NEVER proactively create documentation files (*.md) or README files unless explicitly requested
- NEVER save working files, text/mds, or tests to the root folder
- ALWAYS read a file before editing it
- NEVER commit secrets, credentials, or .env files

## Code Standards (from .praxis/features/coding-guidelines.md)

- **Functional first** — functions > classes. Classes only for long-lived mutable state with lifecycle (connect/close).
- **Zod schemas = source of truth** — define shape once in Zod, derive TS type via `z.infer`. Never duplicate.
- **Named exports only** — no default exports (except Expo Router route files).
- **`type` over `interface`** — use `type` for everything.
- **Result objects internally** — fallible functions return `{ success, error }`. TRPCError at procedure boundaries.
- **Factory functions over classes** — closures for config-holding objects.
- **Config via injection** — only `env.ts` reads `process.env`. Everything else uses `getEnv()`.
- **One concept per file** — files under 500 lines. Extract at 3+ repetitions.
- **Colocated tests** — `user.ts` + `user.test.ts` side by side.
- **Import order** — node builtins → external → internal packages → relative. Blank lines between groups.
- **Naming** — camelCase files (PascalCase React components), UPPER_SNAKE_CASE constants, `is`/`has`/`can` booleans.

## Package Conventions (from .praxis/features/adding-packages.md)

- `"type": "module"` — all packages use ESM
- `"private": true` — monorepo packages aren't published to npm
- `workspace:*` for internal deps
- `exports` field required for importable packages
- `composite: true` in tsconfig for library packages imported by others
- Barrel exports in `src/index.ts` — consumers import from package name, never internal paths
- `vitest.config.ts` with colocated `*.test.ts` files
- Turbo handles build ordering via `^build` — no manual ordering needed

## Build & Test

```bash
# Build all packages
pnpm build           # turbo build — shared first, then dependents

# Test all packages
pnpm test            # turbo test

# Type check
pnpm typecheck       # turbo typecheck

# Dev (all packages, watch mode)
pnpm dev

# Database
pnpm db:generate     # Generate Drizzle migrations
pnpm db:migrate      # Run migrations
pnpm db:studio       # Drizzle Studio
pnpm db:seed         # Seed data (idempotent: admin, alice, bob)

# Docker (local Postgres)
pnpm docker:up       # Start Postgres container
pnpm docker:init     # Start + generate + migrate
pnpm docker:reset    # Destroy volume + restart
```

- ALWAYS run tests after making code changes
- ALWAYS verify build succeeds before committing
- ALWAYS verify typecheck passes

## File Organization

- NEVER save to root folder — use the directories below
- Use `/packages` for all source code (monorepo packages)
- Use colocated `*.test.ts` files for tests (next to source)
- Use `/docs` for documentation and markdown files
- Use `/scripts` for utility scripts
- Use `/openspec` for OpenSpec workflow artifacts
- Use `/.praxis` for feature guides (existing — read before building)

## Security Rules

- NEVER hardcode API keys, secrets, or credentials in source files
- NEVER commit .env files or any file containing secrets
- Always validate user input at system boundaries (Zod)
- Always sanitize file paths to prevent directory traversal

<!-- OCR:START -->
# Open Code Review Instructions

These instructions are for AI assistants handling code review in this project.

Always open `.ocr/skills/SKILL.md` when the request:
- Asks for code review, PR review, or feedback on changes
- Mentions "review my code" or similar phrases
- Wants multi-perspective analysis of code quality
- Asks to map, organize, or navigate a large changeset

Use `.ocr/skills/SKILL.md` to learn:
- How to run the 8-phase review workflow
- How to generate a Code Review Map for large changesets
- Available reviewer personas and their focus areas
- Session management and output format

Keep this managed block so 'ocr init' can refresh the instructions.

<!-- OCR:END -->
