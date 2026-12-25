import { existsSync, readFileSync } from "node:fs";

import {
  AuthorFinalizeRecordSchema,
  EvidenceTraceSchema,
  authorFinalizeRecordsPath,
  rotatedTracePath,
  tracePath,
  type AuthorFinalizeRecord,
  type EvidenceTrace,
} from "@dusk/core-schema";
import type { z } from "zod";

/**
 * Readers for the durable records the POC audit correlates against. A line that
 * does not parse is counted, never dropped silently: the ids it held will be
 * reported as unavailable, and the count says why that may be.
 */

export type JsonlRead<T> = { records: T[]; malformed_lines: number };

function readJsonl<S extends z.ZodTypeAny>(paths: string[], schema: S): JsonlRead<z.infer<S>> {
  const records: Array<z.infer<S>> = [];
  let malformed_lines = 0;
  for (const path of paths) {
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line.trim().length === 0) continue;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        malformed_lines += 1;
        continue;
      }
      const parsed = schema.safeParse(json);
      if (parsed.success) records.push(parsed.data);
      else malformed_lines += 1;
    }
  }
  return { records, malformed_lines };
}

/** Every surviving trace event, oldest first: the rotated ring generation, then the current file. */
export const readEvidenceTraces = (root: string): JsonlRead<EvidenceTrace> =>
  readJsonl([rotatedTracePath(root), tracePath(root)], EvidenceTraceSchema);

/** Every finalize record, oldest first. */
export const readFinalizeRecords = (root: string): JsonlRead<AuthorFinalizeRecord> =>
  readJsonl([authorFinalizeRecordsPath(root)], AuthorFinalizeRecordSchema);
