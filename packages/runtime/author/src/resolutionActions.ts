/**
 * The closed menu of Stage-2 tension resolutions. Each one is executable by the
 * later stages (a new draft, a patch, a rewrite, an edge) or narrows the request;
 * the generator rejects a model proposal outside it, so the user is never offered
 * a resolution that finalize cannot carry out.
 */
type ActionSpec = { appliesTo: "existing" | "prerequisite" | "any"; label: (target: string) => string };

export const RESOLUTION_ACTION_NAMES = [
  "author_under_existing",
  "patch_existing",
  "rewrite_existing",
  "supersede_existing",
  "relate_to_existing",
  "narrow_request",
  "drop_from_request",
  "author_prerequisite_here",
  "author_prerequisite_first",
  "proceed_without_prerequisite",
] as const;
export type ResolutionAction = (typeof RESOLUTION_ACTION_NAMES)[number];

export const RESOLUTION_ACTIONS: Record<ResolutionAction, ActionSpec> = {
  author_under_existing: { appliesTo: "existing", label: (t) => `Author the new intent under ${t} and leave ${t} unchanged` },
  patch_existing: { appliesTo: "existing", label: (t) => `Patch ${t}: change its description, obligation or relates_to edges, keep its clauses` },
  rewrite_existing: { appliesTo: "existing", label: (t) => `Rewrite the clauses of ${t}` },
  supersede_existing: { appliesTo: "existing", label: (t) => `Author a new intent that supersedes ${t}` },
  relate_to_existing: { appliesTo: "existing", label: (t) => `Leave ${t} unchanged and add a relates_to edge from the new intent` },
  narrow_request: { appliesTo: "any", label: (t) => `Narrow the request so it stays clear of ${t}` },
  drop_from_request: { appliesTo: "any", label: () => "Drop this part of the request" },
  author_prerequisite_here: { appliesTo: "prerequisite", label: (t) => `Draft ${t} in this dialog as well` },
  author_prerequisite_first: { appliesTo: "prerequisite", label: (t) => `Author ${t} in its own dialog first, then return to this request` },
  proceed_without_prerequisite: { appliesTo: "prerequisite", label: (t) => `Proceed now and author ${t} separately` },
};

export type ResolutionOption = { action: ResolutionAction; detail?: string };

/** Read one model-proposed option; null when it is not an action from the menu. */
export function readResolutionOption(raw: unknown): ResolutionOption | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { action, detail } = raw as Record<string, unknown>;
  const known = RESOLUTION_ACTION_NAMES.find((a) => a === action);
  if (known === undefined) return null;
  return typeof detail === "string" && detail.trim().length > 0 ? { action: known, detail } : { action: known };
}

export function renderResolutionOption(option: ResolutionOption, target: string): string {
  const label = RESOLUTION_ACTIONS[option.action].label(target);
  return option.detail ? `${label} — ${option.detail}` : label;
}
