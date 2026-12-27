<p align="center"><img src="docs/assets/banner.png" alt="pelegate: an owner agent delegating to child agents through a mailbox" width="100%"></p>

# pelegate

[![CI](https://github.com/jszaday/pi-pelegate/actions/workflows/ci.yml/badge.svg)](https://github.com/jszaday/pi-pelegate/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@jszaday/pi-pelegate)](https://www.npmjs.com/package/@jszaday/pi-pelegate) [![license](https://img.shields.io/github/license/jszaday/pi-pelegate)](LICENSE)

pelegate lets one [pi](https://github.com/earendil-works/pi) session (the owner) delegate bounded work to other pi sessions (children), each in its own terminal run by [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`, a headless terminal supervisor), and lets sessions message each other through a file mailbox. It removes the need to babysit an agent tree: you can watch any child, and limits end in an interrupt and a notice, never an automatic kill.

**Status:** experimental and unofficial, derived from [pi-herdsman](https://github.com/boadij/pi-herdsman); not affiliated with or endorsed by it or by [herdr-core](https://github.com/herdrdev/herdr-core).

## Why use it

- A long task fills your context -> delegate it to a child with its own context and terminal, and read back only its result.
- You want to leave agents running -> depth and concurrency caps bound the tree, and a limit asks you to look instead of killing anything.
- Sessions cannot talk to each other -> peers in the same `hc` core message each other through a durable file mailbox.
- You cannot see what a child is doing -> `hc attach` shows its terminal, and the owner can inspect its transcript and evidence.

## Quick start

Requirements:

- Node.js 22.19 or newer.
- pi. The tests and smoke runs use pi 1.10.0; versions before it are not tested.
- herdr-core `hc` 0.1.23 with its server running (`hc server start`). pelegate does not start it.
- No pi-herdsman: remove or disable it first, because both register delegation tools.

```sh
pi install npm:@jszaday/pi-pelegate
```

Start pi inside an `hc` terminal. The model gets the delegation tools, starting with `list_agents` and then `delegate_agent`. Two commands are for you: `/pelegate` lists the agents this session delegated to, with the `hc attach <terminal>` command to watch one, and `/pelegate-settings` shows every effective setting and where it came from.

Try this prompt: "Delegate to a child agent: list the TODO comments in this repository and report the count. Then tell me what it found." The model lists the available definitions, delegates, and the child's terminal appears in `/pelegate`. Its result arrives in your session as a message, and the terminal closes once you have it.

To check that the extension loaded without calling a model:

```sh
pi list
echo '{"type":"get_commands"}' | pi --mode rpc --no-session
```

The second command lists `pelegate` and `pelegate-settings`. Usage reference: [docs/usage.md](docs/usage.md). Other install routes (git, a local checkout): [docs/install.md](docs/install.md).

## Using pelegate and pi-bg together

[pelegate](https://github.com/jszaday/pi-pelegate) delegates work to child pi sessions; [pi-bg](https://github.com/jszaday/pi-bg) runs shell commands in the background. Each works on its own. Installed together, they connect through pi-bg's versioned event contract on pi's event bus (`pi-bg:query` and `pi-bg:wake`; the contract is defined in [pi-bg's DESIGN.md](https://github.com/jszaday/pi-bg/blob/main/DESIGN.md), sections 8.5 and 18). Neither package imports the other, and removing either one leaves the other working as it does alone.

| Capability                                                                                                                                            | pi-bg alone | pelegate alone | Both                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | -------------- | ----------------------------------------------------- |
| Background shell tasks (`ctrl+b`, `bg_*` tools, `/bg`)                                                                                                | Yes         | No             | Yes, also in children that load the user's extensions |
| Delegate to child sessions, message peers                                                                                                             | No          | Yes            | Yes                                                   |
| Owner sees a child's running background tasks                                                                                                         | No          | No             | Yes, in `list_agents` and the status widget           |
| A child that ends its turn with tasks running is asked once to wait for, stop or keep them                                                            | No          | No             | Yes                                                   |
| A child's result lists tasks still running, and its terminal stays open until they end (up to `delegation.closeOnResultHoldMs`, 5 minutes by default) | No          | No             | Yes                                                   |
| `bg_wait` ends early when pelegate delivers a message                                                                                                 | No          | No             | Yes                                                   |
| In a child, a process that outlives its task and is not adopted is stopped (pi-bg 0.4.0 or later)                                                     | No          | No             | Yes, by default                                       |

**Leftover processes in children.** When a task exits and leaves a process running, pi-bg reports it to the agent, which can adopt it with `bg_adopt` until the end of its next turn. What happens to one nobody adopts is pi-bg's `leftovers` setting: `report` (leave it running; one still in the task's process group is killed when the session ends, and one that left the group, such as a `setsid` or daemon process, keeps running) or `stop` (stop it, of either kind). Your own sessions keep pi-bg's default, `report`. pelegate starts every pi child with `PI_BG_LEFTOVERS=stop`, which overrides the `leftovers` setting in pi-bg's config files. To turn this off, set `PI_BG_LEFTOVERS=report` in the environment of the session that delegates (for example `PI_BG_LEFTOVERS=report pi`); children, grandchildren and resumed children then get your value. This includes a detached service that a child starts, for example a server for its owner: it is stopped unless the child adopts it, and an adopted process is stopped when the child's session ends, so turn the default off for a service that must outlive the child. pi-bg stops only what it has reported to the child, so a process it did not detect, or reported too late for the command's result, can keep running. A definition with its own `tools` list needs `bg_adopt` in it, or its child cannot keep such a process. pi-bg before 0.4.0 ignores the variable. While the value is `stop`, pelegate also tells a child with pi-bg, in a hidden message, that such processes may be stopped, detached ones included, and, when it has `bg_adopt`, that it can adopt one it needs.

```sh
pi install npm:@jszaday/pi-bg
pi install npm:@jszaday/pi-pelegate
```

## Features

| Feature           | What you get                                                                                                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Delegation        | `delegate_agent` starts a child in its own `hc` terminal ([tools](docs/tools.md))                                                      |
| Owner control     | `resume_agent`, `steer_agent`, `interrupt_agent`, `reply_agent` and `stop_agent` ([tools](docs/tools.md))                              |
| Inspection        | `list_agents`, `inspect_agent`, `read_agent_transcript` and `read_evidence` ([tools](docs/tools.md))                                   |
| Child tools       | `await_owner`, `notify_owner` and `attach_handoff` let a child ask, notify and hand files back ([tools](docs/tools.md))                |
| Peer messaging    | `list_peers`, `message_peer` and the `pelegate` command between sessions in one `hc` core ([usage](docs/usage.md), [CLI](docs/cli.md)) |
| File mailbox      | the only transport between agents; at-least-once delivery with receipts ([design](docs/design.md))                                     |
| Change journal    | between periodic scans, owners read only the mailboxes a write names ([design](docs/design-mailbox-journal.md))                        |
| Run limits        | depth, concurrent children and live agents per tree are settings ([settings](docs/settings.md))                                        |
| Agent definitions | markdown files with YAML frontmatter, layered global and per project ([usage](docs/usage.md#agent-definitions))                        |

## Metrics

Counts of file system work (calls and directory entries), not timings, so they do not depend on the machine. Each comes from a merged pull request, which describes the workload. The change journal is unreleased; the others shipped in 0.4.0. `npm run bench` reproduces the method; see [CONTRIBUTING.md](CONTRIBUTING.md#performance-regression-check).

| Change                                                                                          | Before to after                                                                         | Scope                                                                                                     |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Owner discovery on the change journal ([#331](https://github.com/jszaday/pi-pelegate/pull/331)) | 14,840 to 936 metadata calls per owner tick, against walking the store                  | 256 finished agents with 8 records each and 2 writing agents, polling alone (as on a network file system) |
| Burst of peer messages ([#193](https://github.com/jszaday/pi-pelegate/pull/193))                | 20 records parsed and at most 3 listings, where each receipt re-listed the inbox        | burst of 20 after 60 retained                                                                             |
| Retention sweep ([#186](https://github.com/jszaday/pi-pelegate/pull/186))                       | 298 to 100 fsyncs                                                                       | 100 expired mailboxes                                                                                     |
| Retention pass ([#222](https://github.com/jszaday/pi-pelegate/pull/222))                        | 109,977 to 59,825 synchronous fs calls per pass; asynchronous calls unchanged at 12,135 | synthetic store of 500 mailboxes x 16 records and 4,000 evidence snapshots, steady-state pass             |

## Documentation

- [Usage](docs/usage.md): packages, tools and commands, settings, agent definitions, the command-line client, migrating from pi-herdsman
- [Install](docs/install.md), [tools](docs/tools.md), [settings](docs/settings.md), [CLI](docs/cli.md), [Claude Code plugin](docs/claude-plugin.md)
- [Design](docs/design.md) and [prior art](docs/prior-art.md)
- [Changelog](CHANGELOG.md) and [contributing](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md) and [community contributors](CONTRIBUTORS.md)

## Status

Experimental and unofficial: a personal port of the delegation and messaging parts of pi-herdsman to herdr-core. `@jszaday/pi-pelegate` (the pi extension) and `@jszaday/pelegate` (the runtime and the `pelegate` command-line client, a separate package that does not need pi) release at one version, shown by the npm badge. Tested with pi 1.10.0 on Node 22.19.0 and 24 in CI. The Claude Code integration is experimental and may change in any release. The runtime API is unstable before 1.0. Security reports: [SECURITY.md](SECURITY.md). Questions and bugs: [issues](https://github.com/jszaday/pi-pelegate/issues).

## License

Apache-2.0. pelegate is derived from pi-herdsman by Jeffrey Boadi; files copied or adapted from it carry a note naming the original, and [NOTICE](NOTICE) records the derivation.
