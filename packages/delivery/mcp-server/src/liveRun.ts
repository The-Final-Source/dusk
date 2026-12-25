import type { RuntimeResult, VerifierFactory } from "@dusk/core-schema";
import { setCancelFlag } from "@dusk/runtime-cancel";
import { getActiveRun, type ImplementSummary, type RunImplementDeps, type TaskRunner } from "@dusk/runtime-orchestrator";

/**
 * The one `dusk_implement` run that may be live in this process, plus what this
 * server session has produced so far. The orchestrator's active-run registry is
 * process-global, so a second concurrent run would steal the first one's bead
 * lookup — sending its engineer to the main checkout, where nothing is gated.
 * Hence: one run at a time, tracked here.
 */
type LiveRun = { settled: Promise<unknown>; inFlightTasks: number };

let live: LiveRun | undefined;

/** Beads and checkpoints this session's runs created — the scope of a session-wide cancel. */
type SessionWork = { beads: Set<string>; checkpoints: Set<string> };
const workByRoot = new Map<string, SessionWork>();

export function sessionWork(rootDir: string): SessionWork {
  const existing = workByRoot.get(rootDir);
  if (existing) return existing;
  const created: SessionWork = { beads: new Set(), checkpoints: new Set() };
  workByRoot.set(rootDir, created);
  return created;
}

export const liveBeadIds = (): string[] => [...(getActiveRun()?.beads.keys() ?? [])];

export const isRunLive = (): boolean => live !== undefined;

/** Count model calls while they run, so a cancel can report honestly how many it had to drain. */
function countInFlight(run: LiveRun, deps: RunImplementDeps): RunImplementDeps {
  const counted = async <T>(call: () => Promise<T>): Promise<T> => {
    run.inFlightTasks += 1;
    try {
      return await call();
    } finally {
      run.inFlightTasks -= 1;
    }
  };
  const taskRunner: TaskRunner = (call) => counted(() => deps.taskRunner(call));
  const verifierFactory: VerifierFactory = (ctx) => counted(async () => deps.verifierFactory(ctx));
  return { ...deps, taskRunner, verifierFactory };
}

/** Run one implement pipeline as the live run, remembering the work it leaves behind. */
export async function trackRun(deps: RunImplementDeps, start: (deps: RunImplementDeps) => Promise<RuntimeResult<ImplementSummary>>): Promise<RuntimeResult<ImplementSummary>> {
  let settle = (): void => {};
  const run: LiveRun = { inFlightTasks: 0, settled: new Promise<void>((resolve) => (settle = resolve)) };
  live = run;
  const work = sessionWork(deps.rootDir);
  try {
    // The pipeline registers its beads before its first await.
    const pending = start(countInFlight(run, deps));
    for (const id of liveBeadIds()) work.beads.add(id);
    const result = await pending;
    const token = result.success ? undefined : result.error.details?.resume_token;
    if (typeof token === "string") work.checkpoints.add(token);
    return result;
  } finally {
    live = undefined;
    settle();
  }
}

export type DrainOutcome = { drained: true; tasksDrained: number } | { drained: false };

/**
 * Cooperative stop (RFC §10.1.2): flag the beads, then wait for the run to end
 * on its own. Never touches a worktree an agent may still be writing into.
 */
export async function drainLiveRun(reason: string, beadIds: string[], timeoutMs: number): Promise<DrainOutcome> {
  const run = live;
  if (!run) return { drained: true, tasksDrained: 0 };
  if (beadIds.length === 0) setCancelFlag(reason);
  for (const id of beadIds) setCancelFlag(reason, id);
  const tasksDrained = run.inFlightTasks;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const drained = await Promise.race([run.settled.then(() => true), timeout]);
  clearTimeout(timer);
  return drained ? { drained: true, tasksDrained } : { drained: false };
}
