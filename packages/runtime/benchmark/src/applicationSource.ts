/**
 * Phase-6 §5.1 — the "application source" predicate (design D4, provenance axis).
 *
 * This is the PROVENANCE classifier ONLY: which COMMITS must carry the full v9
 * trailer set. It is orthogonal to the coverage axis (governed by
 * `decoration.ignore`, enforced by the runtime) — a file can be trailer-exempt
 * yet coverage-required (e.g. `package.json` is `dusk init` scaffold for
 * provenance but carries a `package.json.intent` sidecar for coverage). This
 * module makes NO coverage claim; it only answers "must this file's commit carry
 * pipeline trailers?".
 *
 * Required (pipeline-produced, trailer-required): all runtime application source
 * AND all test bodies under the pyramid suffixes (`unit-tests`/`integration-tests`/
 * `e2e-tests`).
 *
 * Exempt (trailer-exempt scaffold — an explicit, enumerated, minimal allowlist):
 * the `dusk init` output; the stack-config files (`package.json`/`tsconfig`/
 * `vitest.config`/Drizzle config/docker-compose); generated migrations (SQL + meta
 * JSON only); root and `docs/` markdown; and the Vitest infra provisioning
 * (`globalSetup` + the e2e app-boot helper + the project-side Dusk vitest reporter).
 *
 * Fail-safe: an UNKNOWN path defaults to **required**. The trailer-exempt set can
 * only ever SHRINK what the auditor checks; defaulting unknowns to required means
 * a newly-introduced source path cannot silently launder hand-written code — it
 * is trailer-required until someone deliberately adds it to the allowlist.
 */

export type SourceClass = "required" | "exempt";

export type ClassifySourceResult = {
  classification: SourceClass;
  /** Which allowlist rule matched (for exempt), or the required-reason — for diagnostics. */
  reason: string;
};

/** Pyramid test-layer directory suffixes — a test BODY under any of these is trailer-required. */
export const PYRAMID_SUFFIXES = ["unit-tests", "integration-tests", "e2e-tests"] as const;

/** Normalize a repo-relative path: strip a leading `./`, collapse `\\` → `/`, drop a leading `/`. */
function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/** Extensions a runtime can execute. Scaffold that may only be data is never exempt with one of these. */
const CODE_EXTENSION = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|sh|wasm|node)$/i;

/** True when the path names executable code (as opposed to config data, SQL, YAML or prose). */
export function isCodePath(path: string): boolean {
  return CODE_EXTENSION.test(path);
}

/**
 * The trailer-EXEMPT scaffold allowlist (design D4). Each entry is a predicate
 * over the normalized repo-relative path. Order does not matter — any match means
 * exempt. Keep this set minimal and justified; anything NOT matched is required.
 *
 * `data` rules cover non-executable files, so a code file can never use one (no
 * `.ia/helpers.ts`, no `src/migrations/handler.ts`). `code` rules cover the few
 * scaffold files that ARE code; they never apply under a `src/` directory, so
 * application code cannot qualify by borrowing a scaffold file name.
 */
const EXEMPT_RULES: ReadonlyArray<{ reason: string; kind: "data" | "code"; match: (p: string, base: string) => boolean }> = [
  // --- Stack-config files (`dusk init` output / hand-authored scaffold). ---
  { reason: "package-manifest", kind: "data", match: (_p, base) => base === "package.json" },
  { reason: "lockfile", kind: "data", match: (_p, base) => /\.lock$|^pnpm-lock\.yaml$|^package-lock\.json$/.test(base) },
  { reason: "tsconfig", kind: "data", match: (_p, base) => /^tsconfig(\..+)?\.json$/.test(base) },
  { reason: "vitest-config", kind: "code", match: (_p, base) => /^vitest\.config\.[cm]?[jt]s$/.test(base) },
  { reason: "drizzle-config", kind: "code", match: (_p, base) => /^drizzle\.config\.[cm]?[jt]s$/.test(base) },
  { reason: "docker-compose", kind: "data", match: (_p, base) => /^docker-compose(\..+)?\.ya?ml$/.test(base) },
  { reason: "dockerfile", kind: "data", match: (_p, base) => base === "Dockerfile" || base === ".dockerignore" },
  { reason: "env-file", kind: "data", match: (_p, base) => /^\.env(\..+)?$/.test(base) },
  { reason: "git-meta", kind: "data", match: (_p, base) => base === ".gitignore" || base === ".gitattributes" },
  // Prose cannot carry application behaviour; only the root and `docs/`.
  { reason: "documentation", kind: "data", match: (p) => /^(?:docs\/.+|[^/]+)\.md$/i.test(p) || p === "LICENSE" },

  // --- `dusk init` output (the `.ia/` + `.claude/` scaffold and the project Dusk config). ---
  { reason: "dusk-init-ia-scaffold", kind: "data", match: (p) => p.startsWith(".ia/") },
  { reason: "dusk-init-config", kind: "data", match: (p) => p === "dusk.config.yml" || p === ".mcp.json" },
  { reason: "dusk-init-claude-scaffold", kind: "data", match: (p) => p.startsWith(".claude/") },

  // --- Generated migrations: drizzle-kit writes SQL plus `meta/*.json`, nothing else. ---
  { reason: "generated-migration", kind: "data", match: (p) => /(^|\/)(drizzle|migrations)\/([^/]+\.sql|meta\/[^/]+\.json)$/.test(p) },

  // --- Vitest infra provisioning (D8): globalSetup + e2e app-boot helper + project reporter. ---
  { reason: "vitest-global-setup", kind: "code", match: (_p, base) => /^global[._-]?setup\.[cm]?[jt]s$/i.test(base) },
  { reason: "e2e-app-boot-helper", kind: "code", match: (_p, base) => /^(app[._-]?boot|boot[._-]?app|test[._-]?app)\.[cm]?[jt]s$/i.test(base) },
  { reason: "dusk-vitest-reporter", kind: "code", match: (_p, base) => /^dusk[a-z._-]*reporter\.[cm]?[jt]s$/i.test(base) },
];

/**
 * Classify a repo-relative source path on the PROVENANCE axis. A test body under
 * a pyramid suffix is always required (it proves P6-T3/T4 were Dusk-produced),
 * even if it would otherwise look like config. Otherwise the exempt allowlist is
 * consulted; an unmatched path defaults to required (fail-safe). A `<file>.intent`
 * sidecar takes the class of the file it decorates: `package.json.intent` is
 * scaffold because `package.json` is.
 */
export function classifyApplicationSource(path: string): ClassifySourceResult {
  const p = normalizePath(path);
  const segments = p.split("/");
  const base = segments[segments.length - 1] ?? p;

  if (base.endsWith(".intent") && base !== ".intent") return classifyApplicationSource(p.slice(0, -".intent".length));

  // Pyramid test bodies are trailer-required regardless of any exempt rule —
  // they ARE the proof the pipeline produced the tests (D4). Intent files live
  // under suffix-named directories too, but they are specs, not test bodies.
  if (!p.startsWith(".ia/")) {
    for (const suffix of PYRAMID_SUFFIXES) {
      if (segments.includes(suffix)) {
        return { classification: "required", reason: `pyramid-test-body:${suffix}` };
      }
    }
  }

  const isCode = isCodePath(p);
  const underSrc = segments.slice(0, -1).includes("src");
  for (const rule of EXEMPT_RULES) {
    if (rule.kind === "data" ? isCode : underSrc) continue;
    if (rule.match(p, base)) return { classification: "exempt", reason: rule.reason };
  }

  // Unknown → required (fail-safe). A path we have not explicitly exempted must
  // prove its pipeline provenance.
  return { classification: "required", reason: "unmatched-defaults-required" };
}

/** Convenience boolean: true when the file's commit must carry the full v9 trailer set. */
export function isTrailerRequired(path: string): boolean {
  return classifyApplicationSource(path).classification === "required";
}
