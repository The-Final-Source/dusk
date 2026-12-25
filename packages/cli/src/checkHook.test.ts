import { describe, test, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createTempRepo } from "@dusk/test-harness";

import { initProject } from "./init.js";
import { checkHook } from "./checkHook.js";
import { DUSK_MARKER } from "./settingsMerge.js";

const GATE = fileURLToPath(new URL("../../delivery/pre-tool-use/dist/cli.js", import.meta.url));
const hookCommand = `node ${GATE}`;

describe("dusk doctor --check-hook (P1-T15)", () => {
  test("exit 0 on a correct install", () => {
    const repo = createTempRepo({ git: false });
    initProject(repo.dir, { hookCommand });
    expect(checkHook(repo.dir, { hookCommand }).exitCode).toBe(0);
    repo.cleanup();
  });

  test("Phase 6 §1.3 — external repo (no in-repo gate) gets a resolvable hook from the default and round-trips", () => {
    // A standalone repo outside the monorepo has no @dusk/pre-tool-use under its
    // node_modules, so the portable `$CLAUDE_PROJECT_DIR/node_modules/...` form
    // would resolve to a nonexistent path (the greenfield-POC defect). Init with
    // NO explicit hookCommand → computeHookCommand must bake the absolute path to
    // the installed gate, which resolves and round-trips to a clean exit 0.
    const repo = createTempRepo({ git: false });
    initProject(repo.dir); // default command path — the external-repo case
    expect(checkHook(repo.dir).exitCode).toBe(0);
    repo.cleanup();
  });

  test("exit 2 when the marker is missing; --repair fixes it", () => {
    const repo = createTempRepo({ git: false });
    mkdirSync(join(repo.dir, ".claude"), { recursive: true });
    writeFileSync(join(repo.dir, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
    expect(checkHook(repo.dir, { hookCommand }).exitCode).toBe(2);
    expect(checkHook(repo.dir, { repair: true, hookCommand }).exitCode).toBe(0);
    repo.cleanup();
  });

  test("exit 2 on a marker-bearing LEGACY-shape entry (Claude Code never fires it); --repair migrates it", () => {
    // The exact bug class: a dusk-marked entry in the old { match, type, command }
    // shape stamped v1 — Claude Code silently never fired it, but the old checkHook
    // (marker + standalone round-trip only) green-lit it. The shape+version gate
    // must REJECT it, and --repair must migrate it to the firing { matcher, hooks } shape.
    const repo = createTempRepo({ git: false });
    mkdirSync(join(repo.dir, ".claude"), { recursive: true });
    const legacy = { _dusk_marker: DUSK_MARKER, _dusk_managed: "v1", type: "command", match: { tools: ["Write", "Edit"] }, command: hookCommand };
    writeFileSync(join(repo.dir, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [legacy] } }));
    expect(checkHook(repo.dir, { hookCommand }).exitCode).toBe(2);
    expect(checkHook(repo.dir, { repair: true, hookCommand }).exitCode).toBe(0);
    repo.cleanup();
  });

  test.each([
    ["approves everything", "process.exit(0)"],
    ["blocks everything", "process.stderr.write('no');process.exit(2)"],
    // The regression this diagnostic once green-lit: flat Edit payloads waved through.
    ["gates Write but waves Edit through", "let r='';process.stdin.on('data',(c)=>r+=c).on('end',()=>{const i=JSON.parse(r);if(i.tool_name==='Write'&&/export/.test(i.tool_input.content)){process.stderr.write('no');process.exit(2)}})"],
  ])("exit 3 on a handler that %s", (_name, script) => {
    const repo = createTempRepo({ git: false, files: { "handler.cjs": script } });
    const command = `node ${join(repo.dir, "handler.cjs")}`;
    initProject(repo.dir, { hookCommand: command });
    expect(checkHook(repo.dir, { hookCommand: command }).exitCode).toBe(3);
    repo.cleanup();
  });

  test("exit 2 when the matcher leaves a write tool ungated; --repair widens it", () => {
    const repo = createTempRepo({ git: false });
    initProject(repo.dir, { hookCommand });
    const path = join(repo.dir, ".claude/settings.json");
    writeFileSync(path, readFileSync(path, "utf8").replace("Write|Edit|MultiEdit|NotebookEdit", "Write|Edit|MultiEdit"));
    const result = checkHook(repo.dir, { hookCommand });
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain("NotebookEdit");
    expect(checkHook(repo.dir, { repair: true, hookCommand }).exitCode).toBe(0);
    repo.cleanup();
  });

  test("exit 2 on unreadable settings; --repair refuses to overwrite them", () => {
    const broken = '{ "hooks": { "PreToolUse": [ }';
    const repo = createTempRepo({ git: false, files: { ".claude/settings.json": broken } });
    const result = checkHook(repo.dir, { repair: true, hookCommand });
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain("not valid JSON");
    expect(repo.read(".claude/settings.json")).toBe(broken);
    repo.cleanup();
  });

  test("exit 3 on a malfunctioning handler; --repair does NOT auto-fix", () => {
    const repo = createTempRepo({ git: false });
    const broken = join(repo.dir, "broken.cjs");
    writeFileSync(broken, "process.stdout.write('not json');");
    const brokenCommand = `node ${broken}`;
    initProject(repo.dir, { hookCommand: brokenCommand });
    expect(checkHook(repo.dir, { hookCommand: brokenCommand }).exitCode).toBe(3);
    expect(checkHook(repo.dir, { repair: true, hookCommand: brokenCommand }).exitCode).toBe(3);
    repo.cleanup();
  });
});
