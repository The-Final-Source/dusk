import { execFileSync } from "node:child_process";

import { duskError, err, intentsDir, ok, type RuntimeResult } from "@dusk/core-schema";
import { uncommittedUnder } from "@dusk/runtime-worktree";

import type { RunImplementDeps } from "./types.js";

/**
 * Beads work in worktrees cut from a commit, so anything uncommitted is invisible
 * to them. For intents that is fatal (the Engineer would be asked to satisfy a
 * contract its checkout does not contain) and is refused up front — before a
 * single-use resume token is consumed. Other local edits are only a warning.
 */
export function preflight(deps: RunImplementDeps): RuntimeResult<{ warnings: string[] }> {
  const git = (args: string[]): string => execFileSync("git", args, { cwd: deps.rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    git(["rev-parse", "--verify", "HEAD"]);
  } catch {
    return err(duskError("config_invalid", `${deps.rootDir} is not a git repository with at least one commit; dusk implement works in git worktrees`, { recoverable: true, recovery_hint: "git init, commit your files, then retry" }));
  }
  const dir = intentsDir(deps.config);
  const files = uncommittedUnder(deps.rootDir, dir);
  if (files.length > 0) {
    return err(
      duskError("config_invalid", `${files.length} intent file(s) are not committed, so the worktrees this run creates would not contain them: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""}`, {
        recoverable: true,
        step: 1,
        details: { uncommitted_intents: files },
        recovery_hint: `git add ${dir} && git commit -m "intents: …", then retry (if git ignores ${dir}, un-ignore it)`,
      }),
    );
  }
  const modified = git(["status", "--porcelain", "-uno", "--", "."]).split("\n").filter(Boolean).length;
  return ok({ warnings: modified > 0 ? [`${modified} uncommitted change(s) in your checkout were not visible to this run (it works from the last commit)`] : [] });
}
