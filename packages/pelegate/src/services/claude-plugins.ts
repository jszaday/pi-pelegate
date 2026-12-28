// Asks the child's Claude Code which plugins it would load, before it is started (#68). A launch that
// cannot be sure of the answer is refused: a child never starts with plugins silently on.

import { choosePlugins, settingsPluginIds, type PluginChoice } from "../kinds/claude-plugins.ts";
import type { Env } from "../ports/runtime.ts";
import type { LaunchHost } from "./launch.ts";

const LIST_ARGS = ["plugin", "list", "--json"];
const LIST_COMMAND = `claude ${LIST_ARGS.join(" ")}`;

export type ClaudePlugins =
  | { ok: true; enabledPlugins: Record<string, boolean> }
  | { ok: false; message: string; action: string };

export async function claudePlugins(
  host: LaunchHost,
  input: {
    definition: string;
    /** The definition's `plugins`; absent means none. */
    wanted?: readonly string[];
    /** The claude executable, folder and environment the child itself gets. */
    command: string;
    cwd: string;
    env: Env;
    timeoutMs: number;
  },
  signal?: AbortSignal,
): Promise<ClaudePlugins> {
  const { definition, command, cwd, env, timeoutMs } = input;
  const [run, settings] = await Promise.all([
    host.runCommand({ file: command, args: LIST_ARGS, cwd, env, timeoutMs }, signal),
    host.readClaudeSettings({ cwd, env }, signal),
  ]);
  const badSettings = (path: string, reason: string): ClaudePlugins => ({
    ok: false,
    message: `Agent ${definition} was not started: the Claude Code settings file ${path} ${reason}, so the plugins it turns on could not be turned off.`,
    action: "Fix that file, or remove it, then retry.",
  });
  if (!settings.ok) return badSettings(settings.path, `could not be read (${settings.reason})`);
  const configured: string[] = [];
  for (const { path, text } of settings.files) {
    const ids = settingsPluginIds(text);
    if (ids === undefined) return badSettings(path, "is not a JSON settings object");
    configured.push(...ids);
  }
  const choice: PluginChoice = run.ok
    ? choosePlugins(run.stdout, input.wanted ?? [], configured)
    : { unreadable: run.reason };
  if ("enabledPlugins" in choice) return { ok: true, enabledPlugins: choice.enabledPlugins };
  if ("untrusted" in choice)
    return {
      ok: false,
      message: `Agent ${definition} was not started: Claude Code does not trust ${cwd} yet, and the folder holds a plugin that would load once it does.`,
      action: `Run \`claude\` in ${cwd} once, answer its question about trusting the folder, then retry.`,
    };
  if ("missing" in choice)
    return {
      ok: false,
      message: `Agent ${definition} field plugins: ${choice.missing.map((id) => JSON.stringify(id)).join(", ")} is not installed for Claude Code in ${cwd}.`,
      action: `Install it with \`claude plugin install <name>@<marketplace>\`, check the spelling against \`${LIST_COMMAND}\` run there, or remove it from the definition's plugins.`,
    };
  return {
    ok: false,
    message: `Agent ${definition} was not started: its installed plugins could not be listed, so they could not be turned off. \`${LIST_COMMAND}\` in ${cwd} failed: ${choice.unreadable}.`,
    action: `Run \`${LIST_COMMAND}\` in that folder and fix what it reports, or update Claude Code. If it is only slow, raise launch.pluginListTimeoutMs in your global pelegate settings.`,
  };
}
