# @jszaday/pelegate

[![CI](https://github.com/jszaday/pi-pelegate/actions/workflows/ci.yml/badge.svg)](https://github.com/jszaday/pi-pelegate/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@jszaday/pelegate)](https://www.npmjs.com/package/@jszaday/pelegate) [![license](https://img.shields.io/github/license/jszaday/pi-pelegate)](https://github.com/jszaday/pi-pelegate/blob/main/LICENSE)

The host-neutral runtime and command-line client of pelegate. pelegate lets one coding-agent session (the owner) delegate bounded work to other sessions (children), each in its own terminal run by [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`, a headless terminal supervisor), and lets sessions message each other through a file mailbox. This package does not depend on pi; the supported front end is the pi extension, [`@jszaday/pi-pelegate`](https://www.npmjs.com/package/@jszaday/pi-pelegate), which depends on this package at the same version.

**Status:** experimental and unofficial, derived from [pi-herdsman](https://github.com/boadij/pi-herdsman); not affiliated with or endorsed by it or by [herdr-core](https://github.com/herdrdev/herdr-core).

## Requirements

- Node.js 22.19 or newer.
- herdr-core `hc` 0.1.23 with its server running (`hc server start`). pelegate does not start it. Run the CLI from a terminal inside `hc`.

## Install

```sh
npm install --global @jszaday/pelegate
```

## First run

```sh
pelegate --help
pelegate whoami
```

`whoami` prints this session's peer id, name and terminal as JSON; `--text` prints it for people. The other commands are `peers`, `message` and `watch`: see the [command-line reference](https://github.com/jszaday/pi-pelegate/blob/main/docs/cli.md) and the [usage reference](https://github.com/jszaday/pi-pelegate/blob/main/docs/usage.md#the-pelegate-command-line-client).

The Claude Code integration (`pelegate mcp`, `pelegate hook ...` and a plugin) is experimental and may change in any release: [Claude Code plugin](https://github.com/jszaday/pi-pelegate/blob/main/docs/claude-plugin.md).

pi-bg, which runs background shell tasks, works with the pi extension: [Using pelegate and pi-bg together](https://github.com/jszaday/pi-pelegate/blob/main/README.md#using-pelegate-and-pi-bg-together).

Everything else is in the [repository README](https://github.com/jszaday/pi-pelegate/blob/main/README.md). The runtime API is unstable before 1.0.

## License

Apache-2.0. See [LICENSE](https://github.com/jszaday/pi-pelegate/blob/main/LICENSE) and [NOTICE](https://github.com/jszaday/pi-pelegate/blob/main/NOTICE).
