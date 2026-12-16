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

`npm ci` links the workspace packages into `node_modules`, so `pi-pelegate` imports `@jszaday/pelegate` from the checkout. `npm run validate` runs the format check, typecheck, lint, the architecture checks (`npm run check`: numeric literals, the layer table and package boundary, deferred-work tags, and lockstep versions and license files) and the tests of both packages, in an environment isolated from any real `hc` core. After changing the settings schema run `npm run docs:settings`; after changing the CLI command table run `npm run docs:cli`. Set every package's version together with `npm run version:sync -- <version>` (it also rewrites the exact `@jszaday/pelegate` pin in `pi-pelegate`); `npm run check` fails when they disagree. `@jszaday/pi-pelegate@0.1.0` is the older single-package layout and 0.3.0 is the first release of the two-package layout; after `version:sync` run `npm install` so the lockfile follows. Publish `@jszaday/pelegate` before `@jszaday/pi-pelegate` (#84). `npm run pack:smoke` packs both packages, installs the tarballs into an empty directory and runs the installed CLI. CI runs `npm run validate` on Node 22.19.0 and 24, plus the pack checks, for every pull request and push to `main`.

### Performance regression check

`npm run bench -- --base TREE_A --head TREE_B` compares two checkouts of any commits (each a path to a repository root; `git worktree add --detach DIR SHA` makes one) and exits 0 when no regression is flagged, 1 when one is, and 2 on a usage error or a scenario that fails to run. Work counters decide. Each scenario runs once per tree in a fresh process and counts, per unit of work, every call to a function of `node:fs` and `node:fs/promises` under its own name (`readFileSync`, `openSync`, `promises.readFile`, `chmodSync`, ...), the watch callbacks and the store scans: `idle-watch` (an owner watching 285 mailboxes in 41 scopes while foreign children write state, per write), `peer-burst` (delivering a burst of peer messages with held receipts, per message) and `status-read` (reading a mailbox view with many processed records, per read). A short CPU timing of the peer burst, alternating base and head inside one process tree, only confirms: it flags a median ratio above 1.1 when the interquartile ranges of base and head CPU times also separate, and repeats until that is settled or a cap is hit. A tree is loaded as it is, so old commits work; a scenario whose modules a tree lacks reports n/a. `npm run bench -- --tree TREE` prints the counters of one tree. Add `--out FILE` for JSON, `--scenario NAME` for one scenario, `--no-timing` to skip timing, `--scenarios DIR` to use another scenario directory. `test/bench.test.ts` checks that every fs function is counted and that a crash exits 2.

The output has one row per counter: `base` and `head` are per unit of work, `ratio` is head divided by base, and `inf` means base is 0 and head is above 0. A compare takes seconds, not minutes. Run it once per version you support, with both sides under the same pinned cores (for example `taskset -c 2,3 npm run bench -- ...`) and while the machine is otherwise quiet. Tolerance: a counter regresses when head exceeds base by more than the larger of 10% of base and 0.1 per unit. Every counter was identical over three runs of each scenario on two trees on Node 22 and 24, so the 10% is a margin for watch-event coalescing under load, not a measured spread; the 0.1 stops a one-off call from flagging. The fallback poll is moved out of the idle-watch window so counts do not depend on its length. The verdict is blind below that margin: one extra read per status read (about 0.5% of that scenario) passes. The suite catches per-record and per-write regressions, not small constant ones.

## License

Apache-2.0. pelegate is derived from pi-herdsman by Jeffrey Boadi; files copied or adapted from it (source files, the bundled agent definition and the skill) carry a note naming the original, and `NOTICE` records the derivation.
