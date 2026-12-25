import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The argv every model call Dusk makes through the ambient `claude` CLI must
 * carry, so the TARGET repo's Claude Code setup cannot reach the call: its hooks
 * (which fire even with a custom `--system-prompt`, and can block or bill the
 * call), its MCP servers, its project/local settings, and its skills.
 *
 * - `--setting-sources user` rather than `""`: user settings are where ambient
 *   auth can live (`apiKeyHelper`, provider env). `disableAllHooks` still turns
 *   the user's own hooks off.
 * - `--bare` is deliberately NOT used: it skips the ambient sign-in.
 *
 * Project `CLAUDE.md` is excluded by the working directory, not by a flag: run in
 * a neutral cwd (`withNeutralCwd`) unless the call has to edit the repo.
 */
export const HERMETIC_CLAUDE_ARGS: readonly string[] = [
  "--setting-sources",
  "user",
  "--settings",
  '{"disableAllHooks":true}',
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--no-session-persistence",
];

/** Run `body` in a fresh empty directory outside any repo, removed afterwards. */
export async function withNeutralCwd<T>(body: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = mkdtempSync(join(tmpdir(), "dusk-model-call-"));
  try {
    return await body(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
