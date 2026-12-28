// Which plugins a Claude Code child runs with (#68): none, unless its definition names them. Pure:
// it reads the output of `claude plugin list --json` and the settings files, and states what the
// child's settings must say.

import { Type } from "typebox";
import { Value } from "typebox/value";

/**
 * Built-in plugins turned off too. A fixed list, because `claude plugin list` does not show every
 * built-in plugin, and the other built-ins it shows are parts of Claude Code itself: every listed id
 * ending in BUILT_IN_SUFFIX is left as it is. A built-in added later stays on until it is added here.
 */
export const BUILT_IN_PLUGINS_OFF: readonly string[] = ["cc-plugin-easel@builtin"];
const BUILT_IN_SUFFIX = "@builtin";
/** The listing names a plugin of a folder that is not trusted yet by an id that starts with this. */
const SUPPRESSED = "(suppressed)";
/**
 * Flags of `claude` that would replace pelegate's settings or bring plugins of their own, so they
 * may not be in launch.extraArgs for a Claude Code child.
 */
const REFUSED_FLAGS = ["--settings", "--plugin-dir", "--plugin-url", "--add-dir"];

/** The first of REFUSED_FLAGS that `args` holds, also in its `--flag=value` form. */
export function refusedClaudeFlag(args: readonly string[]): string | undefined {
  return REFUSED_FLAGS.find((flag) =>
    args.some((arg) => arg === flag || arg.startsWith(`${flag}=`)),
  );
}

/** The one part of a settings file pelegate reads: the ids under `enabledPlugins`. */
const SETTINGS = Type.Object({
  enabledPlugins: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

/** The plugin ids a settings file names, or undefined when it is not a settings object in JSON. */
export function settingsPluginIds(text: string): string[] | undefined {
  const json = text.replace(/^\u{FEFF}/u, "").trim();
  if (json === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed) || !Value.Check(SETTINGS, parsed)) return undefined;
  const { enabledPlugins = {} } = parsed;
  return Array.isArray(enabledPlugins) ? undefined : Object.keys(enabledPlugins);
}

/** What pelegate reads of the listing; other properties are Claude Code's own and are ignored. */
const LISTING = Type.Array(Type.Object({ id: Type.String({ minLength: 1 }) }));

export type PluginChoice =
  /** `enabledPlugins` for the child's settings: every plugin pelegate decides about. */
  | { enabledPlugins: Record<string, boolean> }
  /** The listing is not what pelegate expects. */
  | { unreadable: string }
  /** The folder is not trusted yet and holds a plugin that would load once it is. */
  | { untrusted: true }
  /** Ids of the definition that are not installed. */
  | { missing: string[] };

export function choosePlugins(
  listing: string,
  wanted: readonly string[],
  /** Ids the settings files name, whether or not they are installed. */
  configured: readonly string[] = [],
): PluginChoice {
  let parsed: unknown;
  try {
    parsed = JSON.parse(listing);
  } catch {
    return { unreadable: "it did not print JSON" };
  }
  if (!Value.Check(LISTING, parsed))
    return { unreadable: "it did not print a list of plugins that each have an id" };
  const installed = new Set(parsed.map((plugin) => plugin.id));
  if ([...installed].some((id) => id.startsWith(SUPPRESSED))) return { untrusted: true };
  const listed = new Set(wanted.map((id) => id.trim()));
  const missing = [...listed].filter(
    (id) => !installed.has(id) && !BUILT_IN_PLUGINS_OFF.includes(id),
  );
  if (missing.length > 0) return { missing };
  const off = [...installed].filter((id) => !id.endsWith(BUILT_IN_SUFFIX));
  return {
    enabledPlugins: Object.fromEntries(
      [...off, ...configured, ...BUILT_IN_PLUGINS_OFF, ...listed].map((id) => [id, listed.has(id)]),
    ),
  };
}
