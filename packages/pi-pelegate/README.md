# @jszaday/pi-pelegate

[![CI](https://github.com/jszaday/pi-pelegate/actions/workflows/ci.yml/badge.svg)](https://github.com/jszaday/pi-pelegate/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@jszaday/pi-pelegate)](https://www.npmjs.com/package/@jszaday/pi-pelegate) [![license](https://img.shields.io/github/license/jszaday/pi-pelegate)](https://github.com/jszaday/pi-pelegate/blob/main/LICENSE)

The [pi](https://github.com/earendil-works/pi) extension for pelegate. It lets one pi session (the owner) delegate bounded work to other pi sessions (children), each in its own terminal run by [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`, a headless terminal supervisor), and lets sessions message each other through a file mailbox. It depends on the [`@jszaday/pelegate`](https://www.npmjs.com/package/@jszaday/pelegate) runtime at the same version; npm installs both.

**Status:** experimental and unofficial, derived from [pi-herdsman](https://github.com/boadij/pi-herdsman); not affiliated with or endorsed by it or by [herdr-core](https://github.com/herdrdev/herdr-core).

## Requirements

- Node.js 22.19 or newer.
- pi. The tests and smoke runs use pi 1.10.0; versions before it are not tested.
- herdr-core `hc` 0.1.23 with its server running (`hc server start`). pelegate does not start it.
- No pi-herdsman: remove or disable it first, because both register delegation tools.

## Install

```sh
pi install npm:@jszaday/pi-pelegate
```

Other routes (git, a local checkout): [docs/install.md](https://github.com/jszaday/pi-pelegate/blob/main/docs/install.md).

## First run

Start pi inside an `hc` terminal. The model gets the delegation tools, starting with `list_agents` and then `delegate_agent`. `/pelegate` lists the agents this session delegated to, with the `hc attach <terminal>` command to watch one, and `/pelegate-settings` shows every effective setting and where it came from. To check that it loaded without a model, run `pi list` and `echo '{"type":"get_commands"}' | pi --mode rpc --no-session`: the second lists `pelegate` and `pelegate-settings`.

With [pi-bg](https://github.com/jszaday/pi-bg) installed too, an owner sees the background tasks a child still runs; see [Using pelegate and pi-bg together](https://github.com/jszaday/pi-pelegate/blob/main/README.md#using-pelegate-and-pi-bg-together).

Features, metrics, usage reference and status are in the [repository README](https://github.com/jszaday/pi-pelegate/blob/main/README.md).

## License

Apache-2.0. See [LICENSE](https://github.com/jszaday/pi-pelegate/blob/main/LICENSE) and [NOTICE](https://github.com/jszaday/pi-pelegate/blob/main/NOTICE).
