# Claude Code plugin

`claude-plugin/` (in the `@jszaday/pelegate` package; experimental) is a Claude Code plugin that sets up pelegate in one step: it bundles the MCP server (`pelegate mcp`) and the hooks that `pelegate hook settings` also prints: `hook rewake` (`asyncRewake`) on `SessionStart` and `Stop`, `hook prompt` on `UserPromptSubmit` and `hook stop` on `Stop`. A session started before an update keeps its old hooks: start a new one ("Confirming a delivery" in `docs/cli.md`). Loading it replaces the hand-written `claude mcp add`, `--settings` and `--mcp-config` steps in `docs/cli.md`. A wake is shown by Claude Code as a "Stop hook blocking error" (it labels every asyncRewake exit 2 that way); a pelegate notice immediately before the text says a delivered message follows and is not an error. The behaviour of the tools, the wake queue and the hooks is documented there; this page covers only the packaging, the Agent-tool question and the live check.

## Use it

Run Claude Code inside an `hc` terminal, in a folder you have trusted, and load the plugin for the session:

```sh
claude --plugin-dir /path/to/pi-pelegate/packages/pelegate/claude-plugin --allowedTools 'mcp__plugin_pelegate_pelegate__*'
```

The plugin is also in the `@jszaday/pelegate` npm package (`claude-plugin/`), so `--plugin-dir "$(npm root -g)/@jszaday/pelegate/claude-plugin"` works for a global install. The whole Claude Code integration, this plugin included, is experimental: it may change in any release. The name `pelegate` is the plugin name, so the tools are `mcp__plugin_pelegate_pelegate__<tool>` (the doc's `mcp__plugin_<plugin>_<server>__<tool>` form) and `/mcp` shows the server as `plugin:pelegate:pelegate`. The `--allowedTools` pattern is optional; without it Claude Code asks before each tool. Do not run `claude plugin install` for a checkout: `${CLAUDE_PLUGIN_ROOT}` would then be a copy outside the checkout (see the assumption below). Hooks and MCP servers are fixed when the session starts; `/reload-plugins` reconnects a changed server but a new session is the reliable way to pick up the hooks.

A status line is not part of the plugin: Claude Code documents `statusLine` as a settings key and lists no plugin component for it. To see this session's agents there, add `pelegate status-line` to your settings ("Claude Code (experimental)" in `docs/usage.md`).

## How the paths resolve

Plugin hooks and MCP servers refer to their own files through `${CLAUDE_PLUGIN_ROOT}`, which Claude Code substitutes in hook `command` and `args` and in MCP `command`, `args` and `env` (plugins reference, "Environment variables"). Both the hooks and the MCP server therefore run `${CLAUDE_PLUGIN_ROOT}/scripts/pelegate-run` with `args` (exec form: no shell, so no quoting). That script (`claude-plugin/scripts/pelegate-run`, POSIX sh) is the one place that finds the two things the plugin cannot name:

- pelegate's CLI entry: `$PELEGATE_MAIN`, else `../src/cli/main.ts` relative to the plugin (a checkout), else `../dist/cli/main.js` (an npm install of `@jszaday/pelegate`, where the plugin sits in the package), else the `pelegate` binary on `PATH` (its symlinks followed one by one with plain `readlink`, which also exists on macOS).
- `node`: `$PELEGATE_NODE`, else `node` on `PATH`, else the newest match under mise, nvm, fnm and volta, `/opt/homebrew`, `/usr/local` and `/usr`. Hook and MCP processes do not reliably have a version-managed `node` on `PATH`.

It then puts node's directory first on `PATH` and runs `node main.ts "$@"`. The `PATH` step matters beyond the launcher: the server's children inherit it, and a pi child starts through `#!/usr/bin/env node`. In the first live run, without it, `delegate_agent` failed with `env: 'node': No such file or directory (exit 127)`.

Assumption, stated plainly: the plugin does not bundle pelegate. The relative lookup only works while the plugin directory stays inside a `@jszaday/pelegate` package or checkout, so a marketplace install, which copies the plugin alone, needs `PELEGATE_MAIN` or `pelegate` on `PATH`. A bundled build is not attempted (#80). When the launcher cannot find node or the CLI entry it prints the cause and the action on stderr and exits 0 for a hook (a hook must never wedge a session) or 1 for the MCP server. The launcher lives in `scripts/`, not `bin/`, because `bin/` is put on the Bash tool's `PATH` and `claude plugin validate` warns about it.

No skill or command is shipped: the tool descriptions and the child preamble carry the usage, and the existing `skills/pelegate-guide` is written for pi.

## Milestone 6: replacing the built-in Agent tool

Question: can a session run with Claude Code's built-in subagent tool disabled and delegate through `delegate_agent` instead?

Answer: yes, and the user applies it. Documented mechanisms:

- `claude --disallowedTools Agent` adds a deny rule for the tool (permissions page: "pass it with the `--disallowedTools` CLI flag"; a deny at any level cannot be overridden by another).
- A `permissions.deny` entry of `Agent` in `~/.claude/settings.json`, a project's `.claude/settings.json` or a file passed with `--settings` has the same effect. `Agent(Explore)`-style rules deny one subagent type only.

Can the plugin set it? Not through anything documented. The plugin manifest and components reference list skills, commands, agents, hooks, MCP servers and the like, and no plugin-level permission rules or settings file; I did not test an undocumented `settings.json` in a plugin. A plugin hook can approximate it: a `PreToolUse` hook with matcher `Agent` that exits 2 with a message pointing at `delegate_agent` blocks the call. That is not shipped, because it would remove the Agent tool for every user of the plugin, and the hook was not run live (#81). The supported route is the flag or a settings deny rule, chosen by the user.

Live result is in the next section. One caveat for users: with `Agent` denied the model also loses built-in subagent types (`Explore`, `Plan`), which pelegate does not replace one for one; its definitions are `researcher-haiku`, `scout-haiku` and the others `list_agents` shows.

## Live check

One throwaway Haiku session per run in an `hc` terminal (cwd already trusted), loaded with `--plugin-dir <plugin> --model haiku --disallowedTools Agent --allowedTools 'mcp__plugin_pelegate_pelegate__*'`:

- MCP tools listed: the session reported thirteen `mcp__plugin_pelegate_pelegate__*` tools (the ten owner tools plus `whoami`, `list_peers`, `message_peer`) and no `Agent` tool.
- `SessionStart` hook armed: the terminal carried the `pelegate.peer` label and `pelegate peers` listed the session.
- Peer wake: a `message` to the session's id arrived as Stop hook feedback at idle. The model declined to act on it (it treats a relayed message as untrusted), which is the model's call, not a wake failure.
- Delegation without the Agent tool: asked to delegate a trivial task, the session called `delegate_agent`; the first run failed on the missing `PATH` entry above. After the launcher fix a second session delegated to a `researcher-haiku` pi child, which answered `ok`; its result woke the owner through the Stop hook, and its terminal was gone afterwards. Both sessions and the child were removed (`hc ls --all` and a process check confirmed).

## Sources

1. https://code.claude.com/docs/en/plugins/components.md (layout, hooks, MCP servers, environment, tool naming).
2. https://code.claude.com/docs/en/plugins/manifest-reference.md (manifest, `${CLAUDE_PLUGIN_ROOT}` and where it resolves, path rules; redirect of `plugins-reference`).
3. https://code.claude.com/docs/en/plugins/create.md (`--plugin-dir`).
4. https://code.claude.com/docs/en/hooks.md (exec form, `asyncRewake`, `timeout`).
5. https://code.claude.com/docs/en/permissions.md (`Agent` deny rules, `--disallowedTools`).
6. https://code.claude.com/docs/en/settings.md (`--settings`, precedence).
