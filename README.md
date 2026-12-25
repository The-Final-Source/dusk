# Dusk

Dusk turns architectural intent into code you can check. You describe what a system must do as small structured **intents**. Agents write the code, every line names the intent it serves, and an independent Verifier judges each claim before anything is committed.

- **Intents** are YAML files under `.ia/intents/`. Each holds clauses (subject, predicate, object) that can be judged one by one.
- **Decorations** link code to intents: `// @intent notifications/create [stores-valid-notification]`. A write gate refuses code that carries none.
- **The pipeline** drafts, gates, verifies, tests and commits one intent at a time, in its own git worktree. Each commit's trailers name the verdict that justified it.

The design is in [the RFC](docs/rfcs/001-mvp-rfc/intent-architecture-proposal.md); the current behaviour is specified in [`openspec/specs/`](openspec/specs/).

## Install

Dusk needs Node 20 or later, git, and the [Claude Code CLI](https://code.claude.com/docs) signed in. It runs on your Claude Code login; no API key is needed.

Dusk is not on the npm registry. Build the package from this repository and install it in your project:

```bash
pnpm install && pnpm build
node packages/cli/scripts/bundle.mjs      # prints the path of the tarball

cd /path/to/your-project
npm install --save-dev /path/to/dusk-cli-<version>.tgz
npx dusk init
npx dusk doctor
```

`dusk init` adds the agents and skills, the write gate and the MCP server. Files you already have are kept, and JSON settings are merged. Commit the result, then restart Claude Code.

## Use

```bash
npx dusk author "cursor pagination for the notifications list"   # a dialog that drafts intents
npx dusk author --continue <dialog-id> "confirm"
npx dusk author --finalize <dialog-id>
git add .ia/intents && git commit -m "intents: pagination"

npx dusk implement "add the notifications list" --scope notifications/list
```

In Claude Code, `/dusk-author` runs the same dialog, and the `dusk_*` tools do everything the CLI does.

`dusk implement` prints each step as it goes. If it stops, it says why, what landed, and the command to continue. Ctrl-C stops it at a point where it can be resumed.

| Command | What it does |
|---|---|
| `dusk validate [scope]` | Check the intents: schema, references, cycles, rules that can never apply |
| `dusk verify <path or scope>` | Ask the Verifier whether the code satisfies its intents |
| `dusk inspect <intent>` | Show who claims an intent and which clauses are satisfied |
| `dusk resolve <bead> <decision>` | Decide a test that the Verifier and the Engineer cannot agree on |
| `dusk doctor` | Check the installation, every decoration and the gate |
| `dusk doctor --static-analysis` | Find code that calls into intents it does not declare |
| `dusk audit --poc <root>` | Audit a project built entirely through Dusk |

`dusk <command> --help` describes the rest.

### Configure tests and checks

Dusk runs Vitest by default. In `dusk.config.yml` you can name another command and the checks that must pass before a commit:

```yaml
test_runner:
  checks:
    - [npx, tsc, --noEmit]
    - [npx, vitest, run]
```

### Know before you start

- Agents run on your machine with your permissions. They can edit files only; the gate rejects edits to `.ia/`, `.claude/` and `dusk.config.yml`. Your test command runs the code they wrote.
- The Verifier is a model. Its verdicts are judgements, not proofs; tests and project checks are what catch a wrong one.
- Beads of one request run one after another, not in parallel.

## This repository

A pnpm and Turborepo monorepo.

| Path | Contents |
|---|---|
| `packages/cli` | The `dusk` command, and the agents and skills it installs |
| `packages/core/*` | Intent schemas, parser, graph, decoration scanner and derived index |
| `packages/runtime/*` | Author dialog, decomposer, pipeline cycles, verifier, test runner, commit and merge, benchmark and audit |
| `packages/delivery/*` | The MCP server and the PreToolUse write gate |
| `packages/intents` | Canonical intents to copy from |
| `packages/fixtures` | Seeded violations and the worked example used to measure the Verifier |
| `packages/{api,web,hooks,mobile,shared}` | The companion platform app: tRPC API, React web, Expo mobile. See [SETUP.md](SETUP.md) |

```bash
pnpm build
pnpm typecheck
pnpm test                # no model calls
pnpm test:correctness    # also runs the suites that call the real model
```
