import { existsSync, readFileSync } from "node:fs";

import type { Verdict } from "@dusk/core-schema";
import {
  compact,
  emptyBeadMemory,
  memoryFilePath,
  parseBeadMemory,
  serializeBeadMemory,
  writeBackMemory,
  type ApproachChannel,
  type BeadMemory,
} from "@dusk/runtime-memory";

import { slotFocusOf } from "./slotFocus.js";

/**
 * The short cycle's writes to bead memory (RFC §9.6.1). Both the Engineer and the
 * Bead-Orchestrator read this file on every fresh spawn — it is the only thing
 * that tells a context-free Engineer what it already tried and why it failed.
 */

const MEMORY_ROLES = ["engineer", "bead-orchestrator"] as const;
const MAX_EVIDENCE_CHARS = 240;

function updateBeadMemory(rootDir: string, beadId: string, update: (memory: BeadMemory) => BeadMemory): void {
  for (const role of MEMORY_ROLES) {
    const path = memoryFilePath(rootDir, "bead", role, { beadId });
    const memory = path && existsSync(path) ? parseBeadMemory(readFileSync(path, "utf8")) : emptyBeadMemory(beadId, role);
    writeBackMemory({ rootDir, scope: "bead", role, content: serializeBeadMemory(update(memory)), ids: { beadId } });
  }
}

export function writeDiagnosisMemory(rootDir: string, beadId: string, text: string): void {
  updateBeadMemory(rootDir, beadId, (memory) => ({ ...memory, current_diagnosis: text }));
}

export function readDiagnosis(rootDir: string, beadId: string): string {
  const path = memoryFilePath(rootDir, "bead", "bead-orchestrator", { beadId });
  if (!path || !existsSync(path)) return "";
  return parseBeadMemory(readFileSync(path, "utf8")).current_diagnosis;
}

/** Memory sections are one entry per line; collapse whitespace and bound the length. */
const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_EVIDENCE_CHARS ? `${flat.slice(0, MAX_EVIDENCE_CHARS - 1)}…` : flat;
};

export type IterationRecord = {
  iter: number;
  channel: ApproachChannel;
  approach: string;
  verdicts: Array<{ intentPath: string; verdict: Verdict }>;
};

/** Record an iteration's failing triples (compacted mechanically past the last three signals). */
export function recordIterationMemory(rootDir: string, beadId: string, record: IterationRecord): void {
  const signals = record.verdicts.flatMap(({ intentPath, verdict }) =>
    verdict.per_triple
      .filter((t) => t.focal_verdict === "fail")
      .map((t) => ({
        iter: record.iter,
        decision: verdict.decision,
        triple_id: `${intentPath}[${t.triple_id}]`,
        polarity: t.polarity,
        focal_verdict: t.focal_verdict,
        support_quality: t.support_quality,
        slot_focus: slotFocusOf(t.rationale),
        approach_label: record.approach,
        channel: record.channel,
        evidence_quote: oneLine(t.rationale),
      })),
  );
  if (signals.length === 0) return;
  updateBeadMemory(rootDir, beadId, (memory) =>
    compact({
      ...memory,
      last_iter: record.iter,
      verifier_signals: [...memory.verifier_signals, ...signals],
      intent_set_in_scope: [...new Set([...memory.intent_set_in_scope, ...record.verdicts.map((v) => v.intentPath)])],
    }),
  );
}
