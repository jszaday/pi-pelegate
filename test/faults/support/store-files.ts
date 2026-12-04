// Small file helpers for the store fault tests (names of record files, directory listings).

import { readdirSync } from "node:fs";
import { join } from "node:path";

/** The `to-owner` file holding result record `id` in `mailbox`. */
export function resultFile(mailbox: string, id: string): string {
  const dir = join(mailbox, "to-owner");
  const name = readdirSync(dir).find((n) => n.includes(`-result-${id}`));
  if (!name) throw new Error(`no result file for ${id} in ${dir}`);
  return join(dir, name);
}

export function storeFiles(dir: string): string[] {
  return readdirSync(dir).sort();
}
