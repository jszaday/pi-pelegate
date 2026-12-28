# Using pelegate

Reference for what the README only introduces: the two packages, the pi extension's tools and commands, settings, agent definitions, the command-line client, the Claude Code integration and moving from pi-herdsman. Installing is in [install.md](install.md).

## Packages

This repository is an npm workspace that releases two packages in lockstep at one version (why: [#60](https://github.com/jszaday/pi-pelegate/issues/60); layout: `docs/design.md`, section 2.1).

| Package                                         | What it is                                                                                                                                  | Use it to                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@jszaday/pelegate` (`packages/pelegate`)       | The host-neutral runtime (mailbox, `hc` client, delegation and messaging services, tool definitions) and the `pelegate` command-line client | message peer sessions from a shell; build another host on the runtime; run the Claude Code integration (experimental) |
| `@jszaday/pi-pelegate` (`packages/pi-pelegate`) | The [pi](https://github.com/earendil-works/pi) extension, the skill and the pi composition roots, built on `@jszaday/pelegate`              | delegate and message from inside pi                                                                                   |

`@jszaday/pi-pelegate` depends on `@jszaday/pelegate` at the exact same version and imports it only through `@jszaday/pelegate`'s published subpaths (`@jszaday/pelegate/services/launch`, ...). The pi extension is the supported way to use pelegate; the CLI and the Claude Code integration are newer.

## Use in pi

Once loaded, the model gets the delegation tools (it starts with `list_agents`, then `delegate_agent`) and, in top-level sessions, `list_peers` and `message_peer`. Two commands are for you:

- `/pelegate` lists the agents this session delegated to, with the `hc attach <terminal>` command to watch one. A finished agent's terminal closes once its result has been delivered, and it drops off the list; `ui.showFinishedAgents` keeps finished agents listed.
- `/pelegate-settings [prefix]` shows every effective setting and where it came from.

The tools and commands are documented in [`docs/tools.md`](tools.md) and the architecture in [`docs/design.md`](design.md). [`docs/cli.md`](cli.md) documents the `pelegate` command-line client for peer messaging. [`docs/prior-art.md`](prior-art.md) surveys other agent harnesses and the failure modes (`FM-nn`) pelegate mitigates. [`docs/claude-plugin.md`](claude-plugin.md) describes the Claude Code plugin (`claude-plugin/` in the `@jszaday/pelegate` package) that sets up the MCP server and wake hooks in one step. `packages/pi-pelegate/skills/pelegate-guide/SKILL.md` is a skill that teaches a pi agent to use the tools well.

## Settings

Settings live under the `pelegate` key of pi's global `settings.json`; a trusted project's `.pi/settings.json` may override only keys marked as project-overridable. Every key, default, bound and unit is in [`docs/settings.md`](settings.md), which is generated from the schema. A bad value is reported by `/pelegate-settings` and falls back to the next layer, so one typo never disables delegation.

## Project trust

pelegate reads a project's `.pi/settings.json`, `.pi/pelegate/agents` and `.pi/skills` only when the project is trusted. An agent definition decides what its child runs, extension files included, so read a project's definitions before you trust it.

- **In pi.** pi must answer that the project is trusted, and either pi had a reason to ask (the folder holds files that pi itself gates, such as `.pi/settings.json`, `.pi/extensions` or `.agents/skills`) or you said so: a decision saved with `/trust`, `--approve`, or `defaultProjectTrust: "always"`. pi counts a folder whose only project files are under `.pi/pelegate` as trusted without asking; pelegate does not, and says so once and in `list_agents`. To allow it, enter `/trust`, choose Trust and restart. A saved "do not trust" wins over `defaultProjectTrust`. pi offers a one-session yes only where it asks, and it counts for that session.
- **In Claude Code.** Claude Code's folder trust does not count. The decision saved in pi for the folder, or `defaultProjectTrust: "always"`, does: run `pi` there, enter `/trust`, then restart the Claude Code session. `PELEGATE_CLI_PROJECT_TRUSTED` is no longer read, because a project's Claude Code settings can set it. Accepting a folder in Claude Code still matters: its settings can then change the environment of the programs Claude Code starts, pelegate included, and so which pi record of decisions pelegate reads (`PI_CODING_AGENT_DIR`). `claude -p` shows no trust question and applied the project's environment settings (Claude Code 2.1.358).
- **Children.** A pi child is started with `--approve` when its owner trusts the folder (unless `launch.approveProject` is false) and with `--no-approve` when it does not. For another folder than the owner's own, the decision saved in pi counts, then `defaultProjectTrust`; a pi owner that refused its project also refuses the folders inside it.
- **A Claude Code child started by 0.5.0** was told nothing about its folder, so under this version it counts as not trusted: the pi agents it starts in that folder or below do not load the project's settings, definitions, skills or extensions, and the Claude Code agents it starts are told the same. It still refuses the names the project's definitions speak for. Close it and start a new one to get the current answer.
- **What the project narrows.** In an untrusted folder the project's overrides do not apply either, including one that removes tools from an agent or disables it: the agent of that name runs as you or pelegate define it.
- **Results.** `delegate_agent` and `resume_agent` say when the definition came from the project.
- **Limits.** Trust is not a sandbox. `AGENTS.md` and `CLAUDE.md` load either way, pi reads a project's `sessionDir` setting before it decides, a saved decision for a folder covers the folders inside it, a child with a shell can do what you can, and Claude Code children follow Claude Code's own trust and project settings.

## Agent definitions

pelegate bundles one definition, `generalist`, as a blank placeholder: its prompt is one neutral sentence and its description says to replace it. Disable it and define your own. Definitions are markdown files with YAML frontmatter and the prompt as the body, read from the locations listed under "Migrating from pi-herdsman" below; a later location overrides an earlier one by `name`.

A file that cannot be applied stops the agent it is for: `delegate_agent` and `resume_agent` refuse to start it, `list_agents` leaves it out and says which file to fix, and no other file of that agent runs in its place, neither one beneath it nor one above it. This covers a file whose frontmatter cannot be read, has a bad value or is over `delegation.definitionFileMaxBytes`, one that contradicts what is beneath it, and two files of one directory with the same name, where one is to be kept. A file counts for the agent its `name:` reads as; where that cannot be read, it counts for the agent of its file name and of any `name:` line at its top. A broken file whose agent has no other file is only skipped, with a warning. A Claude Code session that delegates reads a smaller part of YAML than pi (`key: value` lines, quoted strings, `[a, b]` and `- item` lists), so keep block scalars (`>`, `|`), nested mappings, anchors and indented continuations out of a file it should use.

To disable the built-in, add a file with the same name and `enabled: false` to your global (`<agentDir>/pelegate/agents`) or [trusted](#project-trust)-project (`<cwd>/.pi/pelegate/agents`) directory. A disabled definition is listed as disabled and cannot be delegated to.

```markdown
---
name: generalist
enabled: false
---
```

To add one, put another file in the same directory:

```markdown
---
name: reviewer
description: Reviews a diff and reports findings; never edits.
tools: [read, bash]
---

Review the change you are given. Report each finding with the file and the evidence.
```

**Taking tools away.** pi matches removed names exactly, with `*` in `excludeTools` for any run of characters, and ignores a name no tool has. pelegate judges `excludeTools`, `-name` entries of `tools` and an override's `-name` edits alike. A removal that spells a tool pelegate knows another way (`Bash` for `bash`, Claude Code's `Glob` for `find`) is refused at launch with the name to write, if the child would otherwise keep that tool. A removal that matches nothing pelegate or the owner knows of may belong to an extension, so it only warns, in `list_agents` and in the launch result. pelegate's own tools may be named without `tools.namePrefix`. No definition can take away a tool every child needs: the tools it talks to its owner with and, for a child that may delegate, the tools that run its agents. Removing one is refused, except `delegate_agent`, which turns delegation off. In an override, `noTools: true` also drops the `tools` listed beneath it, and `noBuiltinTools: true` the built-in ones among them; a file that sets either beside its own `tools` grants what it lists, as far as its harness allows.

**Tools that need the owner's approval.** A pi definition can list tools in `approvalTools` (exact names, or `"*"`, see below; composing with `+name`/`-name` like `tools`). The child may call them, but each call is held until its owner agent answers with `answer_tool_call`; an unanswered call is denied after `approval.waitMs`. A name that is also granted (`tools`, a required pelegate tool) or excluded (`excludeTools`) is a definition error naming both fields. An override may still put behind approval a tool that a file beneath it grants by that exact name, and the tool is then no longer granted. And a `harness: claude` definition with `approvalTools` is refused at launch (#236). The owner agent answers, not the user. An owner that is itself a delegated agent can approve alone only what it can run without asking: for a tool it needs approval for, or does not have, its approval waits for its own owner first, and so on up the tree. Approving with `scope: "run"` at the top lets a coordinator decide that tool for the agents below it. A tool the agent's own definition grants in `tools` asks nobody, whatever its owner may run. A gate is only as strong as the child's other grants: a child with an ungated write tool or shell can write records into its own mailbox, and the child runtime does not authenticate the answer's sender, the same as for the existing record kinds. Design: `docs/design-tool-approval.md`.

```markdown
---
name: operator
description: Runs commands only after its owner approves them.
tools: [read]
approvalTools: [bash]
---
```

`approvalTools: ["*"]` (keep the quotes; YAML reads a bare `*` as an alias) gates every tool the launching owner holds that the agent is not granted. The list is taken at each launch and resume, and the `delegate_agent` result names what it became.

```markdown
---
name: junior
description: Reads on its own; asks its owner before anything else.
tools: [read]
approvalTools: ["*", "-write"]
---
```

- `tools` must list the granted tools by plain name (`tools: []` grants none). Otherwise what the agent already has cannot be listed, `list_agents` warns, and the launch is refused.
- To keep a tool out altogether, use `excludeTools` or a `-name` beside `"*"`, as above. A `-name` in `tools`, `noTools` and `noBuiltinTools` only take grants away, so `"*"` then gates those tools if the owner holds them. An overlay whose `approvalTools` has a plain entry replaces the whole list, `-name` entries included.
- pelegate's own tools are never included. Tools the owner itself needs approval for are included: approving a call to one asks the owner's own owner first, unless that owner approved the tool with `scope: "run"`. The launch result names them.
- Under pi's default MCP setup (tools reached through `codemode`), `"*"` covers no MCP tools. Name those you want gated; the agent then also needs `codemode`, granted or gated, to call them.
- The match is by name. If another extension replaces the owner's `bash`, the agent may still run pi's own `bash` after an approval.
- Every ungranted call then asks the owner, so grant the tools the agent uses all the time, and approve with `scope: "run"` where one decision can cover the assignment. An agent with an ungated shell or write tool can get round the gate, as described above, however long the gated list is.
- A Claude Code owner cannot use `"*"`: pelegate cannot list its tools for a pi agent.

The bundled `generalist` sets only `inheritProjectContext` and `inheritSkills`, because pelegate's loader otherwise defaults to no context files (`--no-context-files`) and no skills (`--no-skills`). It sets no `tools`, `noExtensions`, `noSkills` or `extensions`, so the child gets pi's default tools and discovers the user's extensions. Every other field is documented in `packages/pelegate/src/definitions/agent-definitions.ts`. Earlier versions bundled `implementer`, `researcher`, `reviewer`, `scout`, `ship` and `validator`; recreate any you used as your own definitions.

### Definitions for either harness

A definition with `harness: any` lists its tools by names that mean the same kind of access on pi and on Claude Code, so that one file can serve both. The harness (pi or Claude Code) is chosen when the agent is started:

1. A definition of one harness (`harness: pi`, `claude` or none) keeps it, and a call that asks for the other is refused.
2. For `any`, the `harness` parameter of `delegate_agent` wins.
3. Otherwise `delegation.defaultHarness` decides (global settings only, default `pi`).

**Running children on Claude Code is experimental, and for now at your own risk.** Installed plugins are off in such a child unless its definition names them in `plugins` ([below](#claude-code-definitions)). What can still load includes plugins an administrator forces on, hooks and skills from your own settings, and built-in plugins that a later Claude Code adds. The child runs in Claude Code's `dontAsk` mode when the definition closes its tool list, which denies a call that would otherwise prompt, but a call that needs no prompt, or that your permission rules, hooks or mods approve, still runs.

The harness of the session that starts the agent plays no part. `resume_agent` uses the harness the agent ran on, whatever the setting says now; if the definition no longer allows it, the resume is refused, so start a fresh agent. Claude Code children cannot be resumed yet. `list_agents` shows, for example, `harness pi (default; also claude)`, and `inspect_agent` and the launch result name the harness used.

```markdown
---
name: implementer
harness: any
model: sonnet
thinking: high
tools: [read, grep, find, bash, edit, write]
piTools: [ls]
claudeTools: [WebFetch]
---

Make the change you are given.
```

The settings that go with it, in your global settings (`<provider>/<model id>` is a model your pi can run):

```json
{
  "pelegate": {
    "delegation": {
      "defaultHarness": "pi",
      "piModelTiers": ["sonnet=<provider>/<model id>"]
    }
  }
}
```

`delegate_agent({ definition: "implementer", task: "..." })` starts it on pi, with the model of the `sonnet` entry and the tools listed in `tools` and `piTools`. With `harness: "claude"` in the call it starts on Claude Code, with `--model sonnet` and the tools listed in `tools` and `claudeTools`.

The shared names are `read`, `grep`, `find`, `edit`, `write` and `bash`. The rules below apply to the definition after its overrides:

- `tools` is required, as plain names or `[]`, because each harness has its own default set. An override may edit a list with `+name` or `-name`; edits with no list beneath them are refused, as are wildcards, `noTools: true` and `noBuiltinTools: true`.
- `tools`, `excludeTools` and `approvalTools` take only shared names (plain names one per entry), also in a `-name` edit; `tools` and `excludeTools` also take `delegate_agent`. `ls` is not shared (use `find`, or list it in `piTools`), nor are web tools, shell patterns or the tools of extensions. A `-delegate_agent` edit of `tools` takes delegation away.
- `approvalTools: ["*"]` is refused: name the tools.
- `piTools` and `claudeTools` add tools on one harness only, one exact name per entry. Shared names, wildcards and pelegate's own tools are refused in both. `claudeTools` takes only Claude Code tools pelegate knows, such as `WebFetch`. In an override, `+name` and `-name` edit the list; a `-name` that removes nothing is refused, because a misspelled one would leave the tool granted. They never decide whether the child may delegate: `tools: []` with `piTools: [ls]` still starts no pelegate agents. Claude Code's own `Agent` and `Workflow` tools, if named in `claudeTools`, are outside pelegate's `agents` list and depth limit.
- An override that replaces `tools` with a list of plain names, or `[]`, also drops the `piTools`, `claudeTools` and `plugins` of the files beneath it; those set in the same file or above it apply, and `+name` or `-name` edits of `tools` keep them. `noTools: true` drops them too.
- A definition of one harness refuses either field unless it is empty. An override cannot delete an inherited field, so one that sets `harness: pi` or `claude` without replacing `tools` writes `piTools: []` or `claudeTools: []`.
- Removing `bash` (`excludeTools` or a `-bash` edit) also removes that harness's other shells, whichever field listed them: `powershell` on pi, `PowerShell` and `Monitor` on Claude Code. `powershell` in `piTools` is refused when `approvalTools` holds `bash`.
- pelegate cannot check a `piTools` name before the launch, because extensions register their tools inside the child. A child that starts its first turn without one sends its owner a notice and keeps running. It can be a false alarm for a tool its extension registers later, as an MCP server that is still connecting does.
- `model`, when set, is a tier word (`haiku`, `sonnet` or `opus`) or `provider/id`, without a thinking ending such as `:high`; use `thinking`. Other bare words are refused. See "Model tiers" below.
- Every other field follows the chosen harness's rules (see [Claude Code definitions](#claude-code-definitions)): `skills`, `extensions` and `approvalTools`, for example, are refused on Claude Code, and the same file still runs on pi. A definition that says nothing about skills gets none on either harness. A Claude Code child does load its `CLAUDE.md` files; its plugins are only those `plugins` names.

On Claude Code the names become `Read`, `Grep`, `Glob` (for `find`), `Edit`, `Write` and `Bash`, and the only built-in tools of the child are the ones listed in `tools` and `claudeTools`; it also has pelegate's own. Leaving out or removing `bash` also leaves out `PowerShell` and `Monitor`. What a plugin named in `plugins` gives the child is listed below; it adds no MCP tools.

A definition that breaks a rule is not skipped: `list_agents` shows a warning for each broken rule, naming the harness when the rule belongs to one, and `delegate_agent` and `resume_agent` refuse to start it. Its depth, the definitions it may start and whether it may delegate are the same on both harnesses.

**Model tiers.** Claude Code gets the tier word itself, which is its own alias. pi never gets the bare word: it is looked up in `delegation.piModelTiers`, entries `tier=provider/id`, of which the last one of a tier wins. Only your global settings set it, not a project's, because it decides what is spent. A tier without an entry is refused on pi, and `list_agents` warns about it. A `model` given in the call comes first, as for any definition, is passed as written and needs no entry. A resumed agent keeps the model it ran, whatever the setting says now, unless the definition has since been edited to another word or model. If pi no longer offers the model an agent was started with, resuming it fails; start a fresh one. In a definition of one harness a word such as `sonnet` keeps the meaning that harness gives it.

**Upgrade every install before you write `harness: any`**, both the pi extension and the Claude Code CLI or plugin. An older version skips such a file with a warning. If the file is an override that narrows another definition, the wider definition beneath it then runs.

### Claude Code definitions

A definition with `harness: claude` runs Claude Code (experimental). Each field below either applies or is refused with a message naming the field, the cause and the fix. `list_agents` shows the same message as a warning. A field you leave out keeps Claude Code's own default, which differs from pi's: a Claude child then has its default tools, loads its `CLAUDE.md` files and finds your skills. `plugins` is the exception: left out, it means no plugins.

```markdown
---
name: claude-reviewer
description: Reads a repository and reports; cannot change it.
harness: claude
model: haiku
thinking: low
tools: [read, grep, find]
---
```

| Field                                                                              | With `harness: claude`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                                                                            | A Claude Code alias (`haiku`), a full id (`claude-haiku-5-5`), or pi's form (`anthropic/claude-haiku-5-5`, passed without the prefix). Another provider, or pi's `:high` ending, is refused.                                                                                                                                                                                                                                                                                                                                                   |
| `thinking`                                                                         | `low`, `medium`, `high`, `xhigh` and `max` become `--effort`. `off` (or `false`) and `minimal` are refused: Claude Code has no such level.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tools` (names)                                                                    | The child has exactly these built-in tools, and they run without asking. `tools: []` leaves no built-in tool.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tools` (only `-name` entries), `excludeTools`                                     | Removed from Claude Code's default set, or from the list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tools` (only `+name` entries)                                                     | Refused, except with `noTools`: Claude Code cannot add one tool to its default set.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `noTools`, `noBuiltinTools`                                                        | No built-in tools. `noBuiltinTools` beside a granted tool is refused as a contradiction.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `systemPromptMode`                                                                 | `append` adds the body to Claude Code's system prompt; `replace` puts the body in its place and needs a body. pelegate's short preamble is sent either way.                                                                                                                                                                                                                                                                                                                                                                                    |
| `noSkills: true`, `inheritSkills: false`                                           | Turn off skills and slash commands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `inheritGlobalContext`, `inheritAncestorContext`, `inheritProjectContext`          | `true` is Claude Code's behavior. `false` is refused, because pelegate cannot turn those files off yet.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `skills`, `extensions`, `noExtensions: true`, `permission`, `approvalTools` (#236) | Refused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `agents`                                                                           | As for pi: the child may delegate to the listed definitions. `tools: []`, or `noTools` without `delegate_agent` in `tools`, takes delegation away; any other closed list keeps it unless `excludeTools` names `delegate_agent`; a `-delegate_agent` entry also takes it away, in any `tools` list or as an override's edit, until a later `+delegate_agent` or list of plain names. A definition that takes delegation away, for pi or Claude Code, has no agents to start with `resume_agent` either. At the depth limit `agents` is dropped. |
| `plugins`                                                                          | The plugins the child runs with, as exact ids such as `["tool-a@market"]`, as `claude plugin list` prints them. Absent or `[]`: none. An id that is not installed refuses the launch. So does a value that is not a list of ids, and a `-name` that removes nothing. On pi, a `harness: any` definition's list is ignored, and a non-empty list in a pi definition is refused.                                                                                                                                                                 |
| `name`, `description`, `enabled`, `bodyMode`                                       | The same as for pi.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

- **A child's agents.** A Claude Code child with `agents` can start the listed definitions that are bundled or in your global directory. A project's own definitions are not loaded inside a child, and a name that a file in the project's `<cwd>/.pi/pelegate/agents` directory defines cannot be started there at all, even if a bundled or global definition has it. A file there that cannot be read, is over `delegation.definitionFileMaxBytes`, or leaves its name unclear refuses every name. The child's `list_agents` names the file: fix or remove it, or do that work from a session that can start the agent. A Claude Code child starting an agent of its own has had one live check; this refusal of project names has not been run live.
- **Plugins are off unless named.** Before each Claude Code launch pelegate runs `claude plugin list --json` in the child's folder, and reads the ids under `enabledPlugins` in your user settings (in `CLAUDE_CONFIG_DIR` or `~/.claude`) and in the project and local settings of that folder, of its repository root and, for a git worktree, of the main checkout. Every one of those plugins that `plugins` does not name is turned off in the child's settings, installed or not, as are plugins synced from claude.ai and the built-in Easel plugin. To keep a plugin, add its id, for example `plugins: ["tool-a@market"]`; an override can add one with `+tool-a@market`, and a plain `plugins` list replaces the one beneath it. Replacing `tools` with a plain list drops the plugins beneath too, unless the same file sets `plugins`. A plugin that depends on others needs them named too: naming it alone leaves them off, and it starts without working. The child is not started if the plugins cannot be listed (the command fails, prints something else, or takes longer than `launch.pluginListTimeoutMs`), if one of those settings files exists and cannot be read or is not JSON, if the listing shows that the folder is not trusted yet and holds a plugin (run `claude` there once and answer its question), or if `launch.extraArgs` holds `--settings`, `--plugin-dir`, `--plugin-url` or `--add-dir`. Still loaded: plugins an administrator forces on, hooks and skills from your own settings, built-in plugins that a later Claude Code adds, and possibly plugins from a place pelegate does not read, such as settings only the `hc` core's environment points to when `launch.cleanEnv` is off.
- **What a named plugin gives the child.** Its hooks. Not its MCP servers or their tools, because pelegate starts the child with `--strict-mcp-config`. Its skills and commands only if the definition leaves skills on: `noSkills: true` or `inheritSkills: false` turns them off (Claude Code's `--disable-slash-commands`), and a `harness: any` definition has them off unless it sets `inheritSkills: true` or `noSkills: false`. A closed tool list also leaves the child without the `Skill` tool unless it names it (`claudeTools: [Skill]` in a `harness: any` definition).
- **Tool names.** Use pi's names (`read`, `bash`, `edit`, `write`, `grep`, `find`) or Claude Code's (`Read`, `WebFetch`), spelled exactly. `find` is `Glob`; `ls` has no counterpart. Excluding `bash` (or `Bash`) also removes `PowerShell` and `Monitor`, which run commands too, and excluding `edit` (or `Edit`) also removes `NotebookEdit`. An override's `-name` must spell the tool as the definition it edits does, or the launch is refused, whichever file sets `harness`. A later override cannot take back a removal from Claude Code's default set: `["-Bash"]` and then `["+Bash"]` is refused. On a list of plain names it can, if it uses the same spelling. To grant the tool again in either case, write the full list of plain names. An unknown name, a wildcard or a rule such as `Bash(git log)` is refused. So is a tool that waits for a person, such as `AskUserQuestion`.
- **A list also closes Claude Code's side doors.** If `tools` holds plain names or is `[]`, or with `noTools` or `noBuiltinTools`, the child is denied Claude Code's built-in MCP servers, such as computer use and Claude in Chrome, even if you enabled them for all projects. `tools` with only `-name` entries, such as `["-Bash"]`, does not deny them. `Artifact` in the list keeps the artifacts server. `Glob` and `Grep` are denied unless listed, because a subagent can otherwise get them back. The server names come from Claude Code's documentation; pelegate has not tested that each is blocked.
- **A listed tool runs unasked.** `tools: [bash]` lets the child run any command, as it does under pi. Nobody answers prompts in a child, so a call that would still ask, for example because of an `ask` rule in your Claude Code settings, is denied and the child can report it. Your `deny` rules still apply.
- **Without a `tools` list, your Claude Code settings decide.** A child that reaches a permission prompt waits there until someone answers it with `hc attach`. List the tools to avoid that.
- **Gateways and cloud providers.** A Claude Code child gets your `ANTHROPIC_*` variables and `CLAUDE_CODE_OAUTH_TOKEN` at every depth, so a pi child between you and it holds them too, under other names if need be. `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` and the cloud credentials are not passed on unless `launch.envPassthrough` names them; without them a child does not use that provider.
- **`launch.extraArgs` comes last** and can override these flags. The environment variable `CLAUDE_CODE_EFFORT_LEVEL`, if you pass it on, outranks `thinking`.

## Migrating from pi-herdsman

pelegate keeps herdsman's delegation and messaging model but not its supervision features. The differences you will meet:

- **Tool name.** `delegate_agent` replaces herdsman's `agent` tool. A definition that lists `agent` in `tools` or `excludeTools`, or mentions it in its prompt, must say `delegate_agent` instead. The `agents` allowlist field is unchanged.
- **Skills.** herdsman's `load_skill` tool is not ported. Skills reach a child through pi's native `--skill <path>`, driven by the definition's `skills` field.
- **Definition locations.** pelegate searches, lowest precedence first: the bundled definition in `packages/pelegate/src/definitions/agents`; herdsman's old global directory `<agentDir>/agents` (still read, so existing definitions keep working); pelegate's global directory `<agentDir>/pelegate/agents`; and, for a trusted project, `<cwd>/.pi/pelegate/agents`. herdsman's project directory `<cwd>/.pi/agents` and its private-repository layer are not read: move or copy those definitions to the new project path.
- **Frontmatter and YAML.** Definitions are parsed with pi's own frontmatter parser instead of herdsman's reader. A file that does not parse, or whose frontmatter is not a YAML mapping, is skipped with a warning that names the file and the fix, rather than failing discovery as a whole. `list_agents` shows the warnings.
- **Model and directory overrides.** A `model` or `thinking` passed to `delegate_agent` is honored only when `delegation.allowAgentModelOverrides` is on (global settings only, default off) and the model matches `delegation.allowedAgentModels`: exact ids or patterns where `*` matches any run of characters (`anthropic/*`, `*haiku*`), and an empty list allows any model. Omitted, the agent runs the definition's model, then the host default; an inherited owner model is added by launch itself. `resume_agent` pins the model (and its thinking level) only when it was an override for that assignment; otherwise pi restores the session's own model, so a definition edit takes effect on resume. `cwd` needs `delegation.allowAgentCwdOverride` and a top-level owner.
- **Depth.** `delegation.maxAgentDepth` defaults to 4, and `delegation.maxScopeAgents` caps live agents across the whole tree. At the depth limit a child runs as a leaf, with `delegate_agent` removed from its tools.
- **Terminals, not panes.** Panes, splits, focus, workspaces, worktree management, projects and the Chief, Manager and Lead roles are not ported. Use `hc attach <terminal>` to watch an agent.
- **Stop.** A child's terminal closes by itself once its owner has its result (`delegation.closeOnResult`); `stop_agent` is only for abandoning unfinished work. It fences the subtree, then interrupts, waits for the child to go idle (at most `delegation.stopGraceMs`), kills and removes each terminal, top-down. The saved pi session stays resumable with `resume_agent`; a Claude Code agent cannot be resumed.
- **Peers.** `list_peers` and `message_peer` reach other top-level sessions in the same `hc` core (`peers.enabled`). Delegated children get `peers_unavailable`, and sessions outside `hc` are not listed. Sessions on machines connected to `hc` are listed with their machine but cannot be messaged yet (#22).

## The `pelegate` command-line client

```sh
npm install --global @jszaday/pelegate
pelegate --help
```

The peer commands work from any shell inside an `hc` terminal:

- `pelegate whoami` shows this session's peer id, name and terminal.
- `pelegate peers` lists the other live peer sessions `hc` knows.
- `pelegate message <peer> <text...>` sends a message to a peer (session id or unique name).
- `pelegate watch` waits for one message to this terminal, prints it and exits.

The [trace commands](#recording-a-trace) work from any shell, also outside `hc`.

Output is JSON; `--text` prints it for people. `pelegate help <command>` documents each command, its environment variables and its exit codes; the generated reference is [`docs/cli.md`](cli.md). The data root defaults to `<agent dir>/pelegate`, the place pi sessions use, so CLI and pi sessions see each other; `PELEGATE_DATA_DIR` overrides it.

The package ships compiled JavaScript, so it runs from an installed copy; from a checkout it runs the TypeScript directly (`node packages/pelegate/src/cli/main.ts --help`). Run it from a terminal inside `hc`.

## Recording a trace

When a launch or a call is slow and you want to know why, record what each agent process does and how long it takes. Recording is off by default.

1. Set `trace.enabled` to `true` under the `pelegate` key of your global `settings.json` (a project cannot set it), and start a new session or run `/reload`. The agents that this session launches record too.
2. When something was slow, run `pelegate trace keep` soon. Each process holds only its latest history, by default four files of 256 KiB, and drops the oldest. A kept window stays until you clear it, and at most `trace.keptMax` are kept.
3. Run `pelegate trace export slow.json --from <window>` with the name that `keep` printed, or leave out `--from` to export what is recorded now. An existing file is never overwritten. An export that is killed outright can leave a file named `.pelegate-trace-export-<id>.tmp` beside it, which you can delete.
4. Open the file in [ui.perfetto.dev](https://ui.perfetto.dev). Each process has a track, the launch of a pi or Claude Code child is linked to its start, which Perfetto should draw as an arrow, and a call to `hc` that waited for a slower one shows `behind` with the name of that call. A call that has no answer yet is marked `(open)` and is drawn to the end of the recording, also when its process was killed before that.

`pelegate trace status --text` shows whether recording is on, what is recorded and which windows are kept. `pelegate trace clear` deletes all of it, but not your exports. To stop recording, set `trace.enabled` to `false` and start a new session: agents that already run go on until they end, and the live files are deleted once they are older than `trace.maxAgeMs` (a day by default) while a session runs.

What the files hold:

- The files are in `<data root>/trace`, only you can read them, and nothing is sent anywhere. They hold names of operations with their times, outcomes and error codes, start times and ids of processes, run and terminal ids, how deep an agent is nested, and hashes of the host's id and, on Linux, of its boot id. They hold no prompts, answers, labels, paths or error messages.
- An exported file is made to be shared: those ids are replaced by counted numbers, and times count from the first event. It still shows how many agents ran and when they worked, relative to each other. A kept window is not made to be shared.

Limits: the single steps inside a launch and the Claude Code hooks are not recorded, so they show only as time without a call. A killed process loses about the last `trace.flushMs`. A child with another data root, or on another machine, has no arrow. Times between machines are only as exact as their clocks agree. The export lists what is missing. `pelegate trace keep` needs a file system with hard links; without them, export directly. All settings are in [`docs/settings.md`](settings.md), and the reasons in [`docs/design-trace.md`](design-trace.md).

## Claude Code (experimental)

pelegate also ships an experimental Claude Code integration: an MCP server and wake hooks (`pelegate mcp`, `pelegate hook ...`, the group labelled experimental in `pelegate --help`) and a Claude Code plugin that sets them up (`claude-plugin/` inside the `@jszaday/pelegate` package, for example `claude --plugin-dir "$(npm root -g)/@jszaday/pelegate/claude-plugin"`). It lets a Claude Code session own pi or Claude children and be messaged by peers, and a pi owner can launch Claude Code children. Names and behavior may change in any release; the library surface is `@jszaday/pelegate/experimental/claude`. See `docs/claude-plugin.md` and `docs/cli.md`.

`pelegate mcp` serves pelegate's tools to Claude Code over MCP, and `pelegate hook ...` registers the wake hooks that deliver messages to a running session. With them a Claude Code session can own delegated pi or Claude Code children, or run as one. A Claude child is a definition with `harness: claude`; `launch.claudeCommand` names the `claude` binary. The package also ships a Claude Code plugin that sets the MCP server and hooks up in one step:

```sh
claude --plugin-dir "$(npm root -g)/@jszaday/pelegate/claude-plugin"
```

**See your agents in the status line.** `pelegate status-line` prints the agents this Claude Code session started on one line, for example `api lost 3m 2s · db blocked 40s · docs working 5m 1s`. To turn it on, add this to `~/.claude/settings.json` (a plugin has no documented way to set it for you):

```json
{
  "statusLine": {
    "type": "command",
    "command": "pelegate status-line",
    "refreshInterval": 5
  }
}
```

- Each agent has its label, its state and its age. **The age is the time since the agent's first task was sent, not the time in that state:** `db blocked 1m 40s` started 1m 40s ago and is blocked now. `list_agents` and the status widget count it the same way. Those that may need you come first: `exited` (its terminal ended before it finished, or you stopped it), `lost` (its terminal is gone and a message to it was never read), `blocked` (it waits for an answer, which `list_agents` calls `awaiting-owner`, for an approval or for its own agents) and `unknown` (`hc` does not say what it is doing, or cannot be reached). Then come `settling` (its result, or a message to it, is still on the way), `starting`, `working` and `done`.
- **A failure is visible only until its result is delivered.** `exited` shows an agent whose terminal ended. An agent that reports a failure and keeps its terminal shows `settling`, like one that succeeded: the outcome is in the result. By default an agent then leaves the line, as it leaves `list_agents`; `ui.showFinishedAgents` or `ui.finishedRowLingerMs` keeps it longer.
- What does not fit the width, or is over `ui.statusLineMaxAgents`, is counted: `+8: 7 working, 1 done`. pelegate cannot see `statusLine.padding`, so with it set Claude Code may cut the end of the line.
- `refreshInterval` (seconds) keeps the line current while the session is idle. Each refresh starts one short process that reads one small file, however many agents there are.
- With no agents the line is empty. If it stays empty although `list_agents` shows some, check that `pelegate` is on the `PATH` of Claude Code (otherwise use its full path) and that `PELEGATE_DATA_DIR` and `PI_CODING_AGENT_DIR`, if you set them, reach both Claude Code and its MCP server. `PELEGATE_CLI_DEBUG=1 pelegate status-line < /dev/null`, run with Claude Code's `!` prefix, says which file it looked for.
- Run Claude Code inside `hc` to keep the line after `/clear`, `/resume` or `/branch`. These change the session id that Claude Code passes to the status line, while the MCP server keeps the id it was started with; inside `hc` both are found by the terminal instead. Outside `hc` the line then stays empty until you start Claude Code again. When you do, `claude --resume <session-id>` gives the server the right id, while `--continue`, or `--resume` without an id, may not.
- Claude Code sessions in one `hc` terminal, for example in two panes of a `tmux` inside it, share one line: it shows the agents of the first session that has any. Another session can take the line over when the first one's MCP server misses three renewals of its file (`ui.statusLineRefreshMs`), because the machine slept or the server stalled. Give each session its own `hc` terminal.
- Known limit: if a write of the file never returns because a file system hangs, the MCP server may not exit until it is killed.
- After you update pelegate, restart Claude Code: the running MCP server is still the old version, and the line can stay empty until then.
- Claude Code has one status line. To keep yours, call `pelegate status-line` from your script and pass it the same stdin.

Everything in this group is labelled experimental in `pelegate --help`. See [`docs/claude-plugin.md`](claude-plugin.md) and [`docs/cli.md`](cli.md) for what works and what is deferred.

## Runtime API (unstable)

The package's `exports` publish the runtime's layers as subpaths (`@jszaday/pelegate/services/launch`, `@jszaday/pelegate/store/mailbox`, `@jszaday/pelegate/adapters/host`, ...), because `@jszaday/pi-pelegate` composes its extension from them. Only `@jszaday/pi-pelegate` is a supported consumer: every subpath, including the `adapters`, `cli`, `runtime` and `tools` ones, may change in any release before 1.0 without a deprecation. The architecture and the layer rules are in [`docs/design.md`](design.md).
