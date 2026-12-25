import { DEFAULT_TEST_PYRAMID_SUFFIXES, type AuthorGeneration, type DraftIntent, type Triple } from "@dusk/core-schema";

import type { ExistingLookup } from "./existing.js";
import { hasClauses } from "./validateDraft.js";

/**
 * Pure set-mutations over `intents_drafted[]`. Every change a dialog can make to
 * the drafted set lives here, operates on ALL matching drafts, and reports what
 * it did beyond the literal request as a `notes[]` line the user sees.
 */

export const DEFAULT_SUFFIXES: string[] = [...DEFAULT_TEST_PYRAMID_SUFFIXES];

const AUDIT_KEYS = ["tensions_surfaced", "tension_resolutions", "practice_scaffold"] as const;

export type DraftChange = { drafts: DraftIntent[]; notes: string[] };

/** `<parent>` when `id` is `<parent>/<suffix>`; otherwise null. */
export function pyramidParent(id: string | undefined, suffixes: string[]): string | null {
  const suffix = id === undefined ? undefined : suffixes.find((s) => id.endsWith(`/${s}`));
  return id === undefined || suffix === undefined ? null : id.slice(0, -(suffix.length + 1));
}

/** Every implementation draft the test-pyramid pick applies to. */
export const eligibleImpls = (drafts: DraftIntent[], suffixes: string[] = DEFAULT_SUFFIXES): DraftIntent[] =>
  drafts.filter((d) => d.id !== undefined && (d.triples?.length ?? 0) > 0 && d.in_place_edit === undefined && pyramidParent(d.id, suffixes) === null);

export const unpickedImpls = (drafts: DraftIntent[], suffixes: string[] = DEFAULT_SUFFIXES): DraftIntent[] =>
  eligibleImpls(drafts, suffixes).filter((d) => d.pyramid_picked === undefined);

const coverTriple = (triple: Triple, layerNoun: string): Triple => ({
  id: `covers-${triple.id}`,
  subject: `the ${layerNoun} test`,
  predicate: "verifies",
  object:
    triple.polarity === "negative"
      ? `that ${triple.subject} does not ${triple.predicate} ${triple.object}`
      : `that ${triple.subject} ${triple.predicate} ${triple.object}`,
  polarity: "positive",
});

const childDescription = (layerNoun: string, implId: string): string =>
  `${layerNoun[0].toUpperCase()}${layerNoun.slice(1)} tests cover ${implId}.`;

/** Canonical test-pyramid child for a picked layer (RFC §3.4; P4-T3). */
export function pyramidChild(impl: DraftIntent, layer: string): DraftIntent {
  const layerNoun = layer.replace(/-tests$/, "");
  return {
    id: `${impl.id}/${layer}`,
    description: childDescription(layerNoun, impl.id ?? ""),
    obligation: impl.obligation ?? "must",
    compose: "all",
    triples: (impl.triples ?? []).map((t) => coverTriple(t, layerNoun)),
  };
}

/**
 * Apply ONE layer pick to every impl in `targetIds` (an excluded impl records an
 * explicit empty pick). A target's previous children are replaced, so a re-pick
 * drops de-selected layers and never duplicates a retained one.
 */
export function applyLayerPick(drafts: DraftIntent[], pick: { targetIds: string[]; layers: string[]; exclude: string[] }, suffixes: string[]): DraftIntent[] {
  const targets = new Set(pick.targetIds);
  const kept = drafts.filter((d) => {
    const parent = pyramidParent(d.id, suffixes);
    return parent === null || !targets.has(parent);
  });
  const children: DraftIntent[] = [];
  const marked = kept.map((d) => {
    if (d.id === undefined || !targets.has(d.id)) return d;
    const layers = pick.exclude.includes(d.id) ? [] : pick.layers;
    children.push(...layers.map((layer) => pyramidChild(d, layer)));
    return { ...d, pyramid_picked: layers };
  });
  return [...marked, ...children];
}

const impliesTargets = (draft: DraftIntent): string[] => (draft.relates_to ?? []).filter((r) => r.kind === "implies").map((r) => r.target);

/** Merge a (possibly partial) revision into a draft: omitted fields are unchanged. */
function reviseDraft(current: DraftIntent, patch: DraftIntent): DraftIntent {
  const merged: DraftIntent = { ...current, ...patch };
  // triples and antecedent/consequent are alternatives; switching form replaces
  // the group, otherwise a revision could never get rid of the old clauses.
  if (patch.triples !== undefined) {
    if (patch.antecedent === undefined) delete merged.antecedent;
    if (patch.consequent === undefined) delete merged.consequent;
    if (patch.compose === undefined && merged.compose === "implies") delete merged.compose;
  } else if (patch.antecedent !== undefined || patch.consequent !== undefined) {
    delete merged.triples;
    if (patch.compose === undefined) merged.compose = "implies";
  }
  // A newly introduced implies edge has not had its reciprocal answered.
  if (patch.reciprocal_resolved === undefined && impliesTargets(merged).some((t) => !impliesTargets(current).includes(t))) {
    delete merged.reciprocal_resolved;
  }
  return merged;
}

/** Merge a generated draft into the drafted set (by id; an id-less scaffold absorbs the first draft). */
function mergeDraft(drafts: DraftIntent[], patch: DraftIntent): DraftIntent[] {
  const byId = drafts.findIndex((d) => d.id === patch.id);
  if (byId !== -1) return drafts.map((d, i) => (i === byId ? reviseDraft(d, patch) : d));
  const scaffold = drafts.findIndex((d) => d.id === undefined);
  if (scaffold !== -1) return drafts.map((d, i) => (i === scaffold ? { ...d, ...patch } : d));
  return [...drafts, patch];
}

/**
 * Remove drafts and their pyramid children. Removing a child un-picks that layer
 * on its parent; the Stage-2/3 negotiation record survives the removal of the
 * draft that happened to carry it.
 */
export function removeDrafts(drafts: DraftIntent[], ids: string[], suffixes: string[] = DEFAULT_SUFFIXES): DraftIntent[] {
  const removed = new Set(ids);
  const isRemoved = (d: DraftIntent): boolean => {
    const parent = pyramidParent(d.id, suffixes);
    return d.id !== undefined && (removed.has(d.id) || (parent !== null && removed.has(parent)));
  };
  const audit: DraftIntent = {};
  for (const d of drafts.filter(isRemoved)) {
    if (d.tensions_surfaced !== undefined) audit.tensions_surfaced = d.tensions_surfaced;
    if (d.tension_resolutions !== undefined) audit.tension_resolutions = d.tension_resolutions;
    if (d.practice_scaffold !== undefined) audit.practice_scaffold = d.practice_scaffold;
  }
  const kept = drafts
    .filter((d) => !isRemoved(d))
    .map((d) =>
      d.pyramid_picked?.some((layer) => removed.has(`${d.id}/${layer}`))
        ? { ...d, pyramid_picked: d.pyramid_picked.filter((layer) => !removed.has(`${d.id}/${layer}`)) }
        : d,
    );
  for (const key of AUDIT_KEYS) if (kept.some((d) => d[key] !== undefined)) delete audit[key];
  return Object.keys(audit).length > 0 ? [audit, ...kept] : kept;
}

/** Re-key a draft, its pyramid children, and every reference the set makes to them. */
export function renameDraft(drafts: DraftIntent[], from: string, to: string, suffixes: string[] = DEFAULT_SUFFIXES): DraftIntent[] {
  const renamedId = (id: string): string => {
    if (id === from) return to;
    return pyramidParent(id, suffixes) === from ? `${to}${id.slice(from.length)}` : id;
  };
  const renamedRef = (ref: string): string => {
    const aspect = ref.indexOf("[");
    return aspect === -1 ? renamedId(ref) : `${renamedId(ref.slice(0, aspect))}${ref.slice(aspect)}`;
  };
  return drafts.map((d) => ({
    ...d,
    ...(d.id !== undefined ? { id: renamedId(d.id) } : {}),
    ...(pyramidParent(d.id, suffixes) === from && d.description !== undefined ? { description: d.description.split(from).join(to) } : {}),
    ...(d.relates_to ? { relates_to: d.relates_to.map((r) => ({ ...r, target: renamedId(r.target) })) } : {}),
    ...(d.antecedent ? { antecedent: d.antecedent.map((a) => ({ ...a, object: renamedRef(a.object) })) } : {}),
  }));
}

/** Drop edges that point at drafts which just left the set (unless the target is a committed intent). */
function pruneEdges(drafts: DraftIntent[], gone: Set<string>, existing: ExistingLookup): DraftChange {
  const notes: string[] = [];
  const pruned = drafts.map((d) => {
    const dangling = (d.relates_to ?? []).filter((r) => gone.has(r.target) && existing(r.target) === null);
    if (dangling.length === 0) return d;
    for (const r of dangling) notes.push(`Removed the ${r.kind} edge ${d.id} → ${r.target}: ${r.target} is no longer drafted.`);
    return { ...d, relates_to: d.relates_to?.filter((r) => !dangling.includes(r)) };
  });
  return { drafts: pruned, notes };
}

/**
 * Drafts that can never become a file: a grouping node (no clauses, not in the
 * tree) is a directory only; a clause-less draft of an existing intent that
 * changes nothing is a no-op.
 */
function unwritableDrafts(drafts: DraftIntent[], existing: ExistingLookup): Array<{ id: string; note: string }> {
  return drafts.flatMap((d) => {
    if (d.id === undefined || d.in_place_edit !== undefined || hasClauses(d) || d.compose === "implies") return [];
    if (existing(d.id) === null) {
      return [{ id: d.id, note: `Dropped the draft "${d.id}": it has no triples, and a grouping path is a directory only — it gets no intent file.` }];
    }
    const patches = d.description !== undefined || d.obligation !== undefined || (d.relates_to?.length ?? 0) > 0;
    return patches ? [] : [{ id: d.id, note: `Dropped the draft "${d.id}": it changes nothing on the existing intent.` }];
  });
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Re-derive the `covers-*` clauses of children whose impl's triples changed (hand-written child clauses survive). */
function syncChildren(before: DraftIntent[], after: DraftIntent[], suffixes: string[]): DraftChange {
  const notes: string[] = [];
  let drafts = after;
  for (const impl of eligibleImpls(after, suffixes)) {
    const previous = before.find((d) => d.id === impl.id);
    if (!previous || !impl.pyramid_picked?.length || sameJson(previous.triples, impl.triples)) continue;
    const unchanged = (impl.triples ?? []).filter((t) => previous.triples?.some((p) => sameJson(p, t))).map((t) => `covers-${t.id}`);
    const stale = new Set((previous.triples ?? []).map((t) => `covers-${t.id}`));
    drafts = drafts.map((d) => {
      const layer = impl.pyramid_picked?.find((l) => d.id === `${impl.id}/${l}`);
      if (layer === undefined) return d;
      const own = d.triples ?? [];
      const derived = (pyramidChild(impl, layer).triples ?? []).map((t) => (unchanged.includes(t.id) ? (own.find((o) => o.id === t.id) ?? t) : t));
      return { ...d, triples: [...derived, ...own.filter((o) => !stale.has(o.id) && !derived.some((t) => t.id === o.id))] };
    });
    notes.push(`Re-derived the test children of ${impl.id} from its revised triples.`);
  }
  return { drafts, notes };
}

export type DraftDiff = { added: string[]; removed: string[]; updated: string[] };

/** What actually changed in the drafted set (the runtime's own account, never the model's). */
export function diffDrafts(before: DraftIntent[], after: DraftIntent[]): DraftDiff {
  const ids = (drafts: DraftIntent[]): string[] => drafts.flatMap((d) => (d.id === undefined ? [] : [d.id]));
  const [was, now] = [ids(before), ids(after)];
  const find = (drafts: DraftIntent[], id: string): DraftIntent | undefined => drafts.find((d) => d.id === id);
  return {
    added: now.filter((id) => !was.includes(id)),
    removed: was.filter((id) => !now.includes(id)),
    updated: now.filter((id) => was.includes(id) && !sameJson(find(before, id), find(after, id))),
  };
}

/**
 * Apply one generation (or a structured removal) to the drafted set: additive
 * merges, then removals (a drop wins over a re-emission in the same turn), then
 * the invariants — no dangling edges, no container files, no stale children.
 */
export function applyDraftChanges(
  before: DraftIntent[],
  change: Pick<AuthorGeneration, "draftPatch" | "drafts" | "removedDraftIds">,
  options: { suffixes: string[]; existing: ExistingLookup },
): DraftChange {
  const { suffixes, existing } = options;
  const notes: string[] = [];
  let drafts = before;

  for (const patch of [...(change.draftPatch ? [change.draftPatch] : []), ...(change.drafts ?? [])]) {
    if (patch.id !== undefined) drafts = mergeDraft(drafts, patch);
    else if (Object.keys(patch).length > 0) notes.push("Ignored a draft without an id: every draft needs a path.");
  }

  const requested = change.removedDraftIds ?? [];
  for (const id of requested.filter((rid) => !drafts.some((d) => d.id === rid))) {
    notes.push(`Nothing to remove at "${id}": no such draft.`);
  }
  const dropFromSet = (ids: string[]): void => {
    const next = removeDrafts(drafts, ids, suffixes);
    const gone = new Set(diffDrafts(drafts, next).removed);
    const pruned = pruneEdges(next, gone, existing);
    drafts = pruned.drafts;
    notes.push(...pruned.notes);
  };
  if (requested.length > 0) dropFromSet(requested);

  // Dropping a container can empty a patch (its only edge pointed there) → repeat until stable.
  for (let dead = unwritableDrafts(drafts, existing); dead.length > 0; dead = unwritableDrafts(drafts, existing)) {
    notes.push(...dead.map((d) => d.note));
    dropFromSet(dead.map((d) => d.id));
  }

  const synced = syncChildren(before, drafts, suffixes);
  return { drafts: synced.drafts, notes: [...notes, ...synced.notes] };
}

export type ReciprocalEdge = { source: string; target: string };

/**
 * Unanswered reciprocal proposals across ALL eligible impl drafts: `implies`
 * edges whose target can carry a back-edge (it is drafted here or committed) and
 * does not already point back.
 */
export function pendingReciprocals(drafts: DraftIntent[], suffixes: string[], existing: ExistingLookup): ReciprocalEdge[] {
  return eligibleImpls(drafts, suffixes).flatMap((impl) => {
    if (impl.reciprocal_resolved || impl.id === undefined) return [];
    const source = impl.id;
    return [...new Set(impliesTargets(impl))].flatMap((target) => {
      const drafted = drafts.find((d) => d.id === target);
      const onDisk = existing(target);
      if (!drafted && onDisk?.status !== "ok") return [];
      const edges = [...(drafted?.relates_to ?? []), ...(onDisk?.status === "ok" ? onDisk.intent.relates_to : [])];
      return edges.some((e) => e.target === source) ? [] : [{ source, target }];
    });
  });
}

/** Record the reciprocal answer; when confirmed, write the `sibling` back-edges into the drafted set. */
export function resolveReciprocals(drafts: DraftIntent[], edges: ReciprocalEdge[], confirmed: boolean): DraftIntent[] {
  let next = drafts;
  if (confirmed) {
    for (const { source, target } of edges) {
      const backEdge = { kind: "sibling", target: source };
      next = next.some((d) => d.id === target)
        ? next.map((d) => (d.id === target ? { ...d, relates_to: [...(d.relates_to ?? []), backEdge] } : d))
        : [...next, { id: target, relates_to: [backEdge] }]; // a patch of the committed target
    }
  }
  const sources = new Set(edges.map((e) => e.source));
  return next.map((d) => (d.id !== undefined && sources.has(d.id) ? { ...d, reciprocal_resolved: true } : d));
}
