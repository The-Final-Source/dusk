import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type JsonObject = Record<string, unknown>;
export type ReadJsonResult = { success: true; value: JsonObject } | { success: false; error: string };

/** Read a user-owned JSON object file. Missing or empty = `{}`; malformed = an error, never a silent reset. */
export function readJsonObject(path: string): ReadJsonResult {
  if (!existsSync(path)) return { success: true, value: {} };
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  if (text.trim() === "") return { success: true, value: {} };
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return { success: true, value: value as JsonObject };
    return { success: false, error: `${path} does not hold a JSON object` };
  } catch (error) {
    return { success: false, error: `${path} is not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
}

/** Write atomically, and only when the content differs, so a re-run leaves the file untouched. */
export function writeJsonObject(path: string, value: JsonObject): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text, "utf8");
  renameSync(`${path}.tmp`, path);
}
