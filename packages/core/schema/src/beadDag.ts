/**
 * The bead DAG (RFC §6.2; design D2). Produced by the Decomposer (Step 2),
 * consumed by the worktree orchestrator (Step 3, parallel/serial decision) and
 * the merge step (Step 8, topological rebase order). Pinned in the leaf so those
 * packages share one definition without a cycle. Two
 * intents linked by `conflicts` abort the run before a DAG is issued, so no edge
 * ever stands for a conflict.
 */

export const BEAD_EDGE_SOURCES = [
  /** A `relates_to`, path-parent, or test-pyramid relation. */
  "typed-relates-to",
  /** Both beads have claims in the same file. */
  "file-overlap",
  /** Some bead has no claims yet, so which files it will write is unknown: run in sequence. */
  "unpredicted-impact",
] as const;
export type BeadEdgeSource = (typeof BEAD_EDGE_SOURCES)[number];

/** A directed edge `from → to` meaning `from` depends on / serializes after `to`. */
export type BeadEdge = {
  from: string;
  to: string;
  source: BeadEdgeSource;
  /** For `typed-relates-to`: the underlying `RelatesTo.kind` (`implies` / `parent` / …). */
  kind?: string;
};

export type BeadNode = {
  bead_id: string;
  /** The intents in this bead's scope (the directly-touched + auto-added set). */
  intent_paths: string[];
  /** Files the bead is predicted to claim (snapshot-derived; drives file-overlap edges). */
  predicted_files: string[];
};

export type BeadDag = {
  nodes: BeadNode[];
  edges: BeadEdge[];
};

/** Advisory support-overlap warning surfaced in the run summary (non-blocking). */
export type SupportOverlapWarning = {
  kind: "support_overlap";
  beads: [string, string];
  file: string;
  message: string;
};

/** A `relates_to` cycle: the named edge was dropped so the beads could be ordered. */
export type RelatesToCycleWarning = {
  kind: "relates_to_cycle";
  beads: [string, string];
  message: string;
};

export type DecomposerWarning = SupportOverlapWarning | RelatesToCycleWarning;
