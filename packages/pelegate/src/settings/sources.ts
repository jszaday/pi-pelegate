import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveSettings, type Issue, type Resolved } from "./resolve.ts";

/** Key under which pelegate's settings live in pi's settings.json files. */
export const SETTINGS_KEY = "pelegate";

/**
 * Where raw values come from. pi's `getSettings()` returns global and project scopes already merged,
 * so provenance and projectOverridable would be unenforceable; each scope is read from its own file
 * (`fileReaders`). The host supplies the two paths (pi's: `piSettingsPaths` over `getAgentDir()`) and
 * whether the project is trusted (adapters/project-trust.ts). Each reader returns the value of the `pelegate` key, or undefined if absent.
 */
export interface SettingsReaders {
  readGlobal(): unknown;
  /**
   * Undefined when there is no project settings file or no `pelegate` key. Also called when the project
   * is untrusted, only so the ignored file can be reported; the value is never applied then.
   */
  readProject(): unknown;
  isProjectTrusted(): boolean;
  /** Labels for messages, e.g. file paths. */
  globalLabel?: string;
  projectLabel?: string;
}

/** Reads `<file>` as JSON; undefined if missing; throws a message naming the file if unparseable. */
export function readJsonFile(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read ${path}: ${(e as Error).message}. Check its permissions.`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new Error(`${path} is not valid JSON (${(e as Error).message}). Fix or remove the file.`);
  }
}

function pelegateKey(path: string): unknown {
  const parsed = readJsonFile(path);
  if (parsed === undefined) return undefined;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object. Fix or remove the file.`);
  }
  return (parsed as Record<string, unknown>)[SETTINGS_KEY];
}

/** Where the two settings files live; the caller decides, `piSettingsPaths` is the pi layout. */
export interface SettingsPaths {
  globalPath: string;
  projectPath: string;
}

/** pi's layout, the default: `<agentDir>/settings.json` and `<projectDir>/.pi/settings.json`. */
export function piSettingsPaths(agentDir: string, projectDir: string): SettingsPaths {
  return {
    globalPath: join(agentDir, "settings.json"),
    projectPath: join(projectDir, ".pi", "settings.json"),
  };
}

/** Readers over the two settings files named by `paths`. */
export function fileReaders(
  opts: SettingsPaths & { isProjectTrusted: () => boolean },
): SettingsReaders {
  const { globalPath, projectPath } = opts;
  return {
    readGlobal: () => pelegateKey(globalPath),
    readProject: () => pelegateKey(projectPath),
    isProjectTrusted: opts.isProjectTrusted,
    globalLabel: globalPath,
    projectLabel: projectPath,
  };
}

/** Loads and resolves. Unreadable or unparseable files become issues; this never throws. */
export function loadSettings(readers: SettingsReaders): Resolved {
  const extra: Issue[] = [];
  let globalRaw: unknown;
  try {
    globalRaw = readers.readGlobal();
  } catch (e) {
    extra.push({ key: SETTINGS_KEY, layer: "global", message: (e as Error).message });
  }
  const trusted = readers.isProjectTrusted();
  let projectRaw: unknown;
  try {
    projectRaw = readers.readProject();
  } catch (e) {
    extra.push({ key: SETTINGS_KEY, layer: "project", message: (e as Error).message });
  }
  const origins: { global?: string; project?: string } = {};
  if (readers.globalLabel) origins.global = readers.globalLabel;
  if (readers.projectLabel) origins.project = readers.projectLabel;
  const resolved = resolveSettings(globalRaw, projectRaw, trusted, origins);
  resolved.issues.unshift(...extra);
  return resolved;
}
