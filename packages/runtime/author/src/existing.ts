import { existsSync } from "node:fs";
import { join } from "node:path";

import { INTENT_ID_PATTERN, type Intent } from "@dusk/core-schema";
import { readIntentFile } from "@dusk/core-parser";

/**
 * The on-disk side of a dialog: which drafted ids already exist as committed
 * intents. Injected as a lookup so the transition function stays pure — a draft
 * whose id is already in the tree is an EDIT of that file, not a new intent.
 */
export type ExistingIntent = { status: "ok"; intent: Intent } | { status: "unreadable"; reason: string };
export type ExistingLookup = (id: string) => ExistingIntent | null;

/** The empty tree (every draft is a new intent). */
export const noExistingIntents: ExistingLookup = () => null;

export const intentFilePath = (rootDir: string, intentsDir: string, id: string): string => join(rootDir, intentsDir, id, "intent.yaml");

/** Read-through lookup over the intent tree. An id outside the id grammar never touches the filesystem. */
export function existingIntentLookup(rootDir: string, intentsDir: string): ExistingLookup {
  return (id) => {
    if (!INTENT_ID_PATTERN.test(id)) return null;
    const path = intentFilePath(rootDir, intentsDir, id);
    if (!existsSync(path)) return null;
    const loaded = readIntentFile(path, id);
    if (loaded.success) return { status: "ok", intent: loaded.intent };
    return { status: "unreadable", reason: loaded.errors[0]?.message ?? "unknown parse failure" };
  };
}
