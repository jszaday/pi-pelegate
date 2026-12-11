// Small file helpers shared by the smoke scenarios: a failed check, directory walking and pi
// session-file reading.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { textOf, type ScriptMessage } from "./script.ts";

export class Check extends Error {}
export const check = (condition: unknown, message: string): void => {
  if (!condition) throw new Check(message);
};

export function walk(dir: string, suffix: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(path, suffix);
    return entry.name.endsWith(suffix) ? [path] : [];
  });
}

export interface SessionEntry {
  type?: string;
  message?: ScriptMessage & { customType?: string };
  customType?: string;
  content?: unknown;
}

export function readJsonl(path: string): SessionEntry[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as SessionEntry];
      } catch {
        return [];
      }
    });
}

export const entryText = (entry: SessionEntry): string =>
  entry.message ? textOf(entry.message) : textOf({ role: "custom", content: entry.content });
