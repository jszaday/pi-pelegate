# pelegate

pelegate lets one coding-agent session (the owner) delegate bounded work to other sessions (children), each running in its own [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) terminal, and lets sessions message each other, all through a file mailbox. It is derived from pi-herdsman (Copyright 2026 Jeffrey Boadi, Apache-2.0) and does not use the "Herdsman" name for this project.

**Status:** experimental and unofficial. pelegate is a personal port of the delegation and messaging parts of [pi-herdsman](https://github.com/boadij/pi-herdsman) to [herdr-core](https://github.com/herdrdev/herdr-core). It is not affiliated with or endorsed by either project.

## Packages

This repository is an npm workspace that releases two packages in lockstep at one version (why: [#60](https://github.com/jszaday/pi-pelegate/issues/60); layout: `docs/design.md`, section 2.1).

| Package                                         | What it is                                                                                                                                  | Use it to                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@jszaday/pelegate` (`packages/pelegate`)       | The host-neutral runtime (mailbox, `hc` client, delegation and messaging services, tool definitions) and the `pelegate` command-line client | message peer sessions from a shell; build another host on the runtime; run the Claude Code integration (experimental) |
| `@jszaday/pi-pelegate` (`packages/pi-pelegate`) | The [pi](https://github.com/earendil-works/pi) extension, the skill and the pi composition roots, built on `@jszaday/pelegate`              | delegate and message from inside pi                                                                                   |

`@jszaday/pi-pelegate` depends on `@jszaday/pelegate` at the exact same version and imports it only through `@jszaday/pelegate`'s published subpaths (`@jszaday/pelegate/services/launch`, ...). The pi extension is the supported way to use pelegate; the CLI and the Claude Code integration are newer.

## Requirements

- Node.js 22.19 or newer.
- herdr-core `hc` 0.1.23, with its server running (`hc server start`). pelegate does not start the core; when the socket is missing it reports the command to run.
- For the pi extension, pi. The tests and smoke runs use pi 1.10.0; versions before it are no longer tested.

## Install

The pi extension, which is what most people want. Install it as a pi package, then start pi inside an `hc` terminal:

```sh
pi install npm:@jszaday/pi-pelegate
```

Alternatives: `pi install git:github.com/jszaday/pi-pelegate` (the repository root declares the extension and skill, so a git install loads `packages/pi-pelegate`; there is no build step), `pi install <path-to-checkout>` after `npm ci`, or `pi -e <path-to-checkout>/packages/pi-pelegate/src/index.ts` for one run. pelegate replaces pi-herdsman, so remove or disable pi-herdsman first; `docs/install.md` has the details and a no-model check that the extension loaded.

The command-line client, for messaging peer sessions from a shell:

```sh
npm install --global @jszaday/pelegate
pelegate --help
```

The package ships compiled JavaScript, so it runs from an installed copy; from a checkout it runs the TypeScript directly (`node packages/pelegate/src/cli/main.ts --help`). Run it from a terminal inside `hc`.

### Claude Code (experimental)

pelegate also ships an experimental Claude Code integration: an MCP server and wake hooks (`pelegate mcp`, `pelegate hook ...`, the group labelled experimental in `pelegate --help`) and a Claude Code plugin that sets them up (`claude-plugin/` inside the `@jszaday/pelegate` package, for example `claude --plugin-dir "$(npm root -g)/@jszaday/pelegate/claude-plugin"`). It lets a Claude Code session own pi or Claude children and be messaged by peers, and a pi owner can launch Claude Code children. Names and behavior may change in any release; the library surface is `@jszaday/pelegate/experimental/claude`. See `docs/claude-plugin.md` and `docs/cli.md`.

## Use

The pi extension is documented in [`packages/pi-pelegate/README.md`](packages/pi-pelegate/README.md): the tools and commands, settings, agent definitions and migrating from pi-herdsman. The command-line client and the Claude Code integration are documented in [`packages/pelegate/README.md`](packages/pelegate/README.md). The tools are in `docs/tools.md`, the architecture in `docs/design.md`, and `docs/prior-art.md` surveys other agent harnesses and the failure modes (`FM-nn`) pelegate mitigates.

## Development

```sh
npm ci
npm run validate
```

On macOS, run `TMPDIR=/private/tmp npm run validate` to give the tests a short, canonical temporary path for Unix sockets.

`npm ci` links the workspace packages into `node_modules`, so `pi-pelegate` imports `@jszaday/pelegate` from the checkout. `npm run validate` runs the format check, typecheck, lint, the architecture checks (`npm run check`: numeric literals, the layer table and package boundary, deferred-work tags, and lockstep versions and license files) and the tests of both packages, in an environment isolated from any real `hc` core. After changing the settings schema run `npm run docs:settings`; after changing the CLI command table run `npm run docs:cli`. Set every package's version together with `npm run version:sync -- <version>` (it also rewrites the exact `@jszaday/pelegate` pin in `pi-pelegate`); `npm run check` fails when they disagree. `@jszaday/pi-pelegate@0.1.0` is the older single-package layout and 0.3.0 is the first release of the two-package layout; after `version:sync` run `npm install` so the lockfile follows. Publish `@jszaday/pelegate` before `@jszaday/pi-pelegate` (#84). `npm run pack:smoke` packs both packages, installs the tarballs into an empty directory and runs the installed CLI. CI runs `npm run validate` on Node 22.19.0 and 24, plus the pack checks, for every pull request and push to `main`. The `validate` job also prints the slowest test files, slowest first, to its log and job summary (`scripts/ci-test-durations.ts`); compare them with the base branch's latest run when a change touches a hot path. Pull requests additionally run the `every-commit` job, which runs the gate at each earlier commit (`scripts/ci-every-commit.sh`, at most 30 commits, then it warns and skips) so the series bisects, and the `shell-lint` job (`scripts/lint-shell.sh`: shellcheck and a denylist of GNU-only flags, both runnable locally; it needs shellcheck installed).

## License

Apache-2.0. pelegate is derived from pi-herdsman by Jeffrey Boadi; files copied or adapted from it (source files, the bundled agent definition and the skill) carry a note naming the original, and `NOTICE` records the derivation.
