import { StaticAnalysisReportSchema, type DensityEntry, type StaticAnalysisReport, type StaticFinding } from "@dusk/core-schema";
import { conflictingClaims, type DecorationRecord } from "@dusk/core-decoration";

import { parseCallSites, parseDeclarations, parseModuleLinks, type CallSite, type ModuleLinks, type SourceDeclaration } from "./callGraph.js";
import type { DerivedIndex } from "./derivedIndex.js";

/**
 * The `S ⊆ D` decoration-erosion drift detector — Phase 5 design D5 (P5-T5/T6;
 * RFC §4.6, §8.9). For each decorated unit `U`: `D(U)` is the intent set its
 * decorations declare (from the derived index records); `S(U)` is the pure
 * fold over RESOLVED callees' focal intents. **Conservative default:**
 * uninstrumented callees and unresolvable dynamic calls contribute ∅ — no
 * false-positive floods, no heuristics. `--strict-unknowns` additionally emits
 * two classes: `undecorated_callee`, a callee DECLARED in the scanned files with
 * no decoration (a gap to close), and `unresolved_callee`, one that is not — a
 * library, a built-in, a method on some object (information only). Zero-model; framed as drift
 * detection (off the write path), never real-time enforcement.
 */

export type StaticAnalysisMode = "conservative" | "strict-unknowns";

export type StaticAnalysisInput = {
  /** Repo-relative source files under analysis. */
  files: Record<string, string>;
  /** The derived index built over those files' decoration records. */
  index: DerivedIndex;
  mode: StaticAnalysisMode;
};

export type StaticAnalysisFindings = {
  findings: StaticFinding[];
  density_baseline: DensityEntry[];
};

type UnitWithIntents = SourceDeclaration & { intents: Set<string> };

/** Focal intents decorated on/in a unit: declaration-scope records naming it + statement records within its extent. */
function unitIntents(unit: SourceDeclaration, records: DecorationRecord[]): Set<string> {
  const intents = new Set<string>();
  for (const r of records) {
    if (r.file !== unit.file || r.marker !== "intent") continue;
    const onDeclaration = r.scope === "declaration" && r.declaration_name === unit.name && r.line <= unit.startLine;
    const inBody = r.line > unit.startLine && r.line <= unit.endLine;
    if (onDeclaration || inBody) intents.add(r.intent_path);
  }
  return intents;
}

export function analyzeStaticDecoration(input: StaticAnalysisInput): StaticAnalysisFindings {
  const files = Object.keys(input.files).sort();
  const knownFiles = new Set(files);
  const records = input.index.records;

  // Every declaration (decorated or not) resolves callees; only functions are analysed.
  const unitsByFile = new Map<string, UnitWithIntents[]>();
  const declared = new Map<string, UnitWithIntents>();
  const links = new Map<string, ModuleLinks>();
  for (const file of files) {
    const declarations = parseDeclarations(input.files[file], file).map((d) => ({ ...d, intents: unitIntents(d, records) }));
    unitsByFile.set(file, declarations.filter((d) => d.isFunction));
    for (const d of declarations) if (!declared.has(`${file} ${d.name}`)) declared.set(`${file} ${d.name}`, d);
    links.set(file, parseModuleLinks(input.files[file], file, knownFiles));
  }

  /** Follow a name through re-exports to the declaration behind it. */
  const resolveExport = (file: string, name: string, seen = new Set<string>()): UnitWithIntents | undefined => {
    const key = `${file} ${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const own = declared.get(key);
    if (own) return own;
    const module = links.get(file);
    const via = module?.reExports.get(name) ?? module?.imports.get(name);
    if (via) return resolveExport(via.file, via.name, seen);
    for (const star of module?.stars ?? []) {
      const found = resolveExport(star, name, seen);
      if (found) return found;
    }
    return undefined;
  };
  const resolveCallee = (file: string, site: CallSite): UnitWithIntents | undefined => {
    if (site.receiver !== null) {
      const namespace = links.get(file)?.imports.get(site.receiver);
      return namespace?.name === "*" ? resolveExport(namespace.file, site.callee) : undefined;
    }
    return site.kind === "identifier" ? resolveExport(file, site.callee) : undefined;
  };

  const findings: StaticFinding[] = [];
  for (const file of files) {
    for (const unit of unitsByFile.get(file) ?? []) {
      if (unit.intents.size === 0) continue; // only DECORATED units are held to the mandate

      for (const site of parseCallSites(input.files[file], unit)) {
        if (site.callee === unit.name) continue; // self-recursion is not erosion

        const callee = resolveCallee(file, site);
        if (!callee || callee.intents.size === 0) {
          // Conservative default: such callees contribute the EMPTY intent set —
          // never a spurious S ⊄ D finding.
          if (input.mode === "strict-unknowns") {
            findings.push({
              class: callee ? "undecorated_callee" : "unresolved_callee",
              file,
              line: site.line,
              intents_involved: [],
              suggestion: callee
                ? `callee ${site.callee} (${callee.file}:${callee.startLine}) is undecorated — its intent participation is unknown to the S ⊆ D analysis`
                : `callee ${site.callee} is not declared in the scanned files (${site.kind === "dynamic" ? "a method or constructor call" : "a library, built-in, or parameter"}) — outside the S ⊆ D analysis`,
              severity: "info",
            });
          }
          continue;
        }

        const missing = [...callee.intents].filter((intent) => !unit.intents.has(intent)).sort();
        if (missing.length === 0) continue;
        findings.push({
          class: "s_not_subset_d",
          file,
          line: site.line,
          intents_involved: missing,
          suggestion: `callee ${site.callee} participates in ${missing.join(", ")} — declare the intent on ${unit.name} or decompose the call (decorate-or-decompose, RFC §4.5)`,
          severity: "warning",
        });
      }
    }
  }

  const density_baseline: DensityEntry[] = files.map((file) => {
    const units = unitsByFile.get(file) ?? [];
    const decorated = units.filter((u) => u.intents.size > 0).length;
    return { file, decorated_units: decorated, undecorated_units: units.length - decorated };
  });

  return { findings, density_baseline };
}

/**
 * Assemble the structured, schema-valid `StaticAnalysisReport` (6.4; design
 * D10): per-finding `{class, file, line, intents_involved, suggestion,
 * severity}` plus the per-file decoration-density baseline for drift trending.
 */
export function staticAnalysisReport(input: StaticAnalysisInput & { generatedAt: string }): StaticAnalysisReport {
  const { findings, density_baseline } = analyzeStaticDecoration(input);
  return StaticAnalysisReportSchema.parse({
    schema_version: 1,
    generated_at: input.generatedAt,
    mode: input.mode,
    findings,
    density_baseline,
  });
}

/**
 * The conflicts-pair co-decoration flag — Phase 5 P5-T7 (RFC §2.1 `conflicts`
 * row). For every `conflicts` edge (A, B) in the intent graph, any file
 * carrying decorations of BOTH sides is reported with `file:line`. The
 * same predicate the write-time gate uses (`conflictingClaims`), run off the
 * write path; the Decomposer's hard refusal covers bead-issue time.
 */
export function conflictsCoDecoration(index: DerivedIndex): StaticFinding[] {
  const areConflicting = (a: string, b: string): boolean => index.graph.relatedBy(a, "conflicts").includes(b);
  return conflictingClaims(index.records, areConflicting).map(({ file, intents, lines }) => ({
    class: "conflicts_co_decoration",
    file,
    line: Math.max(...lines),
    intents_involved: intents,
    suggestion: `intents ${intents[0]} (line ${lines[0]}) and ${intents[1]} (line ${lines[1]}) are linked \`conflicts\` — the same file must not claim both; move one side or resolve the conflict edge`,
    severity: "error",
  }));
}
