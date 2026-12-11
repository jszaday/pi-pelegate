# pelegate

pelegate lets one coding-agent session (the owner) delegate bounded work to other sessions (children), each running in its own [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) terminal, and lets sessions message each other, all through a file mailbox. It is derived from pi-herdsman (Copyright 2026 Jeffrey Boadi, Apache-2.0) and does not use the "Herdsman" name for this project.

**Status:** experimental and unofficial. pelegate is a personal port of the delegation and messaging parts of [pi-herdsman](https://github.com/boadij/pi-herdsman) to [herdr-core](https://github.com/herdrdev/herdr-core). It is not affiliated with or endorsed by either project.

## Packages

This repository is an npm workspace that releases two packages in lockstep at one version (why: [#60](https://github.com/jszaday/pi-pelegate/issues/60); layout: `docs/design.md`, section 2.1).

| Package                                         | What it is                                                                                                                                  | Use it to                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pelegate` (`packages/pelegate`)                | The host-neutral runtime (mailbox, `hc` client, delegation and messaging services, tool definitions) and the `pelegate` command-line client | message peer sessions from a shell; build another host on the runtime; run the Claude Code integration (experimental) |
| `@jszaday/pi-pelegate` (`packages/pi-pelegate`) | The [pi](https://github.com/earendil-works/pi) extension, the skill and the pi composition roots, built on `pelegate`                       | delegate and message from inside pi                                                                                   |

`@jszaday/pi-pelegate` depends on `pelegate` at the exact same version and imports it only through `pelegate`'s published subpaths (`pelegate/services/launch`, ...). The pi extension is the supported way to use pelegate; the CLI and the Claude Code integration are newer.

## Requirements

- Node.js 22.19 or newer.
- herdr-core `hc` 0.1.23, with its server running (`hc server start`). pelegate does not start the core; when the socket is missing it reports the command to run.
- For the pi extension, pi 1.8.0 or newer.

## Install

The pi extension, which is what most people want. Install it as a pi package, then start pi inside an `hc` terminal:

```sh
pi install npm:@jszaday/pi-pelegate
```

Alternatives: `pi install git:github.com/jszaday/pi-pelegate` (the repository root declares the extension and skill, so a git install loads `packages/pi-pelegate`; there is no build step), `pi install <path-to-checkout>` after `npm ci`, or `pi -e <path-to-checkout>/packages/pi-pelegate/src/index.ts` for one run. pelegate replaces pi-herdsman, so remove or disable pi-herdsman first; `docs/install.md` has the details and a no-model check that the extension loaded.

The command-line client, for messaging peer sessions from a shell:

```sh
npm install --global pelegate
pelegate --help
```

The package ships compiled JavaScript, so it runs from an installed copy; from a checkout it runs the TypeScript directly (`node packages/pelegate/src/cli/main.ts --help`). Run it from a terminal inside `hc`.

### Claude Code (experimental)

pelegate also ships an experimental Claude Code integration: an MCP server and wake hooks (`pelegate mcp`, `pelegate hook ...`, the group labelled experimental in `pelegate --help`) and a Claude Code plugin that sets them up (`claude-plugin/` inside the `pelegate` package, for example `claude --plugin-dir "$(npm root -g)/pelegate/claude-plugin"`). It lets a Claude Code session own pi or Claude children and be messaged by peers, and a pi owner can launch Claude Code children. Names and behavior may change in any release; the library surface is `pelegate/experimental/claude`. See `docs/claude-plugin.md` and `docs/cli.md`.

## Use the pi extension

Once loaded, the model gets the delegation tools (it starts with `list_agents`, then `delegate_agent`) and, in top-level sessions, `list_peers` and `message_peer`. Two commands are for you:

- `/pelegate` lists the agents this session delegated to, with the `hc attach <terminal>` command to watch one. A finished agent's terminal closes once its result has been delivered, and it drops off the list; `ui.showFinishedAgents` keeps finished agents listed.
- `/pelegate-settings [prefix]` shows every effective setting and where it came from.

The tools and commands are documented in `docs/tools.md` and the architecture in `docs/design.md`. `docs/cli.md` documents the `pelegate` command-line client for peer messaging. `docs/prior-art.md` surveys other agent harnesses and the failure modes (`FM-nn`) pelegate mitigates. `docs/claude-plugin.md` describes the Claude Code plugin (`packages/pelegate/claude-plugin/`) that sets up the MCP server and wake hooks in one step. `packages/pi-pelegate/skills/pelegate-guide/SKILL.md` is a skill that teaches a pi agent to use the tools well.

## Settings

Settings live under the `pelegate` key of pi's global `settings.json`; a trusted project's `.pi/settings.json` may override only keys marked as project-overridable. Every key, default, bound and unit is in `docs/settings.md`, which is generated from the schema. A bad value is reported by `/pelegate-settings` and falls back to the next layer, so one typo never disables delegation.

## Agent definitions

pelegate bundles one definition, `generalist`, as a blank placeholder: its prompt is one neutral sentence and its description says to replace it. Disable it and define your own. Definitions are markdown files with YAML frontmatter and the prompt as the body, read from the locations listed under "Definition locations" below; a later location overrides an earlier one by `name`.

To disable the built-in, add a file with the same name and `enabled: false` to your global (`<agentDir>/pelegate/agents`) or trusted-project (`<cwd>/.pi/pelegate/agents`) directory. A disabled definition is listed as disabled and cannot be delegated to.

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

The bundled `generalist` sets only `inheritProjectContext` and `inheritSkills`, because pelegate's loader otherwise defaults to no context files (`--no-context-files`) and no skills (`--no-skills`). It sets no `tools`, `noExtensions`, `noSkills` or `extensions`, so the child gets pi's default tools and discovers the user's extensions. Every other field is documented in `packages/pelegate/src/definitions/agent-definitions.ts`. Earlier versions bundled `implementer`, `researcher`, `reviewer`, `scout`, `ship` and `validator`; recreate any you used as your own definitions.

## Migrating from pi-herdsman

pelegate keeps herdsman's delegation and messaging model but not its supervision features. The differences you will meet:

- **Tool name.** `delegate_agent` replaces herdsman's `agent` tool. A definition that lists `agent` in `tools` or `excludeTools`, or mentions it in its prompt, must say `delegate_agent` instead. The `agents` allowlist field is unchanged.
- **Skills.** herdsman's `load_skill` tool is not ported. Skills reach a child through pi's native `--skill <path>`, driven by the definition's `skills` field.
- **Definition locations.** pelegate searches, lowest precedence first: the bundled definition in `packages/pelegate/src/definitions/agents`; herdsman's old global directory `<agentDir>/agents` (still read, so existing definitions keep working); pelegate's global directory `<agentDir>/pelegate/agents`; and, for a trusted project, `<cwd>/.pi/pelegate/agents`. herdsman's project directory `<cwd>/.pi/agents` and its private-repository layer are not read: move or copy those definitions to the new project path.
- **Frontmatter and YAML.** Definitions are parsed with pi's own frontmatter parser instead of herdsman's reader. A file that does not parse, or whose frontmatter is not a YAML mapping, is skipped with a warning that names the file and the fix, rather than failing discovery as a whole. `list_agents` shows the warnings.
- **Model and directory overrides.** A `model` or `thinking` passed to `delegate_agent` is honored only when `delegation.allowAgentModelOverrides` is on; an inherited owner model is added by launch itself. `cwd` needs `delegation.allowAgentCwdOverride` and a top-level owner.
- **Depth.** `delegation.maxAgentDepth` defaults to 4, and `delegation.maxScopeAgents` caps live agents across the whole tree. At the depth limit a child runs as a leaf, with `delegate_agent` removed from its tools.
- **Terminals, not panes.** Panes, splits, focus, workspaces, worktree management, projects and the Chief, Manager and Lead roles are not ported. Use `hc attach <terminal>` to watch an agent.
- **Stop.** A child's terminal closes by itself once its owner has its result (`delegation.closeOnResult`); `stop_agent` is only for abandoning unfinished work. It fences the subtree, then interrupts, waits for the child to go idle (at most `delegation.stopGraceMs`), kills and removes each terminal, top-down. The saved session stays resumable with `resume_agent`.
- **Peers.** `list_peers` and `message_peer` reach other top-level sessions in the same `hc` core on this machine (`peers.enabled`). Delegated children get `peers_unavailable`, and sessions outside `hc` are not listed. Cross-machine peers are deferred (#22).

## Development

```sh
npm ci
npm run validate
```

`npm ci` links the workspace packages into `node_modules`, so `pi-pelegate` imports `pelegate` from the checkout. `npm run validate` runs the format check, typecheck, lint, the architecture checks (`npm run check`: numeric literals, the layer table and package boundary, deferred-work tags, and lockstep versions and license files) and the tests of both packages, in an environment isolated from any real `hc` core. After changing the settings schema run `npm run docs:settings`; after changing the CLI command table run `npm run docs:cli`. Set every package's version together with `npm run version:sync -- <version>` (it also rewrites the exact `pelegate` pin in `pi-pelegate`); `npm run check` fails when they disagree. `@jszaday/pi-pelegate@0.1.0` is already published, so the first release of the two-package layout must bump past 0.1.0 (`npm run version:sync -- <version>`, then `npm install` so the lockfile follows) and its changelog entry must mark the import-path change as breaking; publish `pelegate` before `@jszaday/pi-pelegate` (#84). `npm run pack:smoke` packs both packages, installs the tarballs into an empty directory and runs the installed CLI. CI runs `npm run validate` on Node 22.19.0 and 24, plus the pack checks, for every pull request and push to `main`.

## License

Apache-2.0. pelegate is derived from pi-herdsman by Jeffrey Boadi; files copied or adapted from it (source files, the bundled agent definition and the skill) carry a note naming the original, and `NOTICE` records the derivation.
