# @jszaday/pelegate

The host-neutral runtime and command-line client of pelegate. pelegate lets one coding-agent session (the owner) delegate bounded work to other sessions (children), each running in its own [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) terminal, and lets sessions message each other, all through a file mailbox. This package has no dependency on pi. It is derived from pi-herdsman (Copyright 2026 Jeffrey Boadi, Apache-2.0) and does not use the "Herdsman" name for this project.

**Status:** experimental and unofficial. The supported front end is the pi extension, [`@jszaday/pi-pelegate`](https://www.npmjs.com/package/@jszaday/pi-pelegate), which depends on this package at the same version. The command-line client and the Claude Code integration are newer.

## Requirements

- Node.js 22.19 or newer.
- herdr-core `hc` 0.1.23, with its server running (`hc server start`). pelegate does not start the core; when the socket is missing it reports the command to run. Run the CLI from a terminal inside `hc`.

## The `pelegate` command

```sh
npm install --global @jszaday/pelegate
pelegate --help
```

The peer commands work from any shell inside an `hc` terminal:

- `pelegate whoami` shows this session's peer id, name and terminal.
- `pelegate peers` lists the other live peer sessions in the same `hc` core.
- `pelegate message <peer> <text...>` sends a message to a peer (session id or unique name).
- `pelegate watch` waits for one message to this terminal, prints it and exits.

Output is JSON; `--text` prints it for people. `pelegate help <command>` documents each command, its environment variables and its exit codes; the generated reference is [`docs/cli.md`](https://github.com/jszaday/pi-pelegate/blob/main/docs/cli.md). The data root defaults to `<agent dir>/pelegate`, the place pi sessions use, so CLI and pi sessions see each other; `PELEGATE_DATA_DIR` overrides it.

## Claude Code (experimental)

`pelegate mcp` serves pelegate's tools to Claude Code over MCP, and `pelegate hook ...` registers the wake hooks that deliver messages to a running session. With them a Claude Code session can own delegated pi or Claude Code children, or run as one. A Claude child is a definition with `harness: claude`; `launch.claudeCommand` names the `claude` binary. The package also ships a Claude Code plugin that sets the MCP server and hooks up in one step:

```sh
claude --plugin-dir "$(npm root -g)/@jszaday/pelegate/claude-plugin"
```

Everything in this group is labelled experimental in `pelegate --help`. See [`docs/claude-plugin.md`](https://github.com/jszaday/pi-pelegate/blob/main/docs/claude-plugin.md) and [`docs/cli.md`](https://github.com/jszaday/pi-pelegate/blob/main/docs/cli.md) for what works and what is deferred.

## Runtime API (unstable)

The package's `exports` publish the runtime's layers as subpaths (`@jszaday/pelegate/services/launch`, `@jszaday/pelegate/store/mailbox`, `@jszaday/pelegate/adapters/host`, ...), because `@jszaday/pi-pelegate` composes its extension from them. Only `@jszaday/pi-pelegate` is a supported consumer: every subpath, including the `adapters`, `cli`, `runtime` and `tools` ones, may change in any release before 1.0 without a deprecation. The architecture and the layer rules are in [`docs/design.md`](https://github.com/jszaday/pi-pelegate/blob/main/docs/design.md).

## Changes

See [`CHANGELOG.md`](CHANGELOG.md) in this package or in the [repository](https://github.com/jszaday/pi-pelegate/blob/main/CHANGELOG.md). Releases of `@jszaday/pelegate` and `@jszaday/pi-pelegate` share one version.

## License

Apache-2.0. pelegate is derived from pi-herdsman by Jeffrey Boadi; `NOTICE` records the derivation.
