// Counts the files the store reads, by kind, at the fs layer under the store: every record, state and
// processed-marks read is one readFileSync followed by one JSON.parse. Counting at the file keeps the
// numbers comparable across trees whose store API differs (a tree that caches reads simply reads
// fewer files). Install after installCounters(), which wraps the same function for the raw total.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import type { Counters } from "./counters.ts";

/** The kind of a mailbox file by its name: state.json, processed-<side>.json, other fixed files, records. */
export function readKind(path: string): string {
  const name = basename(path);
  if (name === "state.json") return "state";
  if (/^processed-.*\.json$/.test(name)) return "processed";
  if (name === "bootstrap.json" || name === "startup.json") return "other";
  return name.endsWith(".json") && path.includes("/mailboxes/") ? "record" : "other";
}

/** Adds `read.state`, `read.record`, `read.processed` and `read.other` (a path read as a string only). */
export function countReadKinds(counters: Counters): void {
  const original = fs.readFileSync as (...args: unknown[]) => unknown;
  (fs as unknown as Record<string, unknown>).readFileSync = function (
    this: unknown,
    ...args: unknown[]
  ) {
    if (typeof args[0] === "string") counters.add(`read.${readKind(args[0])}`);
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
}
