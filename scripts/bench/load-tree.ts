// Imports production modules from any checkout of the repository. A checkout compared against another
// has no node_modules of its own, so a bare import that does not resolve from it is retried from this
// repository's node_modules.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const fallbackParent = pathToFileURL(join(repoRoot, "package.json")).href;
const isBare = (specifier: string): boolean => !/^(\.|\/|file:|node:|data:)/.test(specifier);

if (typeof registerHooks !== "function") {
  throw new Error(
    "module.registerHooks is missing: the bench suite needs Node 22.15 or later. Run it with a newer node binary.",
  );
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!isBare(specifier) || (error as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") {
        throw error;
      }
      return nextResolve(specifier, { ...context, parentURL: fallbackParent });
    }
  },
});

/** Imports `relPath` (for example "packages/pelegate/src/store/mailbox.ts") from the checkout at `tree`. */
export async function importFrom(tree: string, relPath: string): Promise<any> {
  return import(pathToFileURL(join(tree, relPath)).href);
}

/**
 * Whether the checkout at `tree` discovers mailbox changes by the change journal alone: it has the
 * journal (store/journal-notifier.ts) and no `journal.mode` setting. Every tree with the journal had
 * that setting until #320 removed it with scan mode, so such a tree has no store watch or walk to
 * measure. `schema` is the tree's settings/schema.ts.
 */
export function journalOnly(tree: string, schema: { FIELD_BY_KEY: ReadonlyMap<string, unknown> }) {
  return (
    existsSync(join(tree, "packages/pelegate/src/store/journal-notifier.ts")) &&
    !schema.FIELD_BY_KEY.has("journal.mode")
  );
}
