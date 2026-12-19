# Contributing

Read [AGENTS.md](AGENTS.md) first: it holds the rules specific to this repository, and `docs/design.md` is the source of truth where the two overlap. Open pull requests against the template in [.github/pull_request_template.md](.github/pull_request_template.md): one logical change, docs updated in the same change, and the checks you ran.

Everyone taking part in this project, in issues, pull requests and discussions, is expected to follow the [code of conduct](CODE_OF_CONDUCT.md).

- **Don't edit `CHANGELOG.md`.** Describe the user-visible change in the PR description and a maintainer adds the entry when merging. This keeps open PRs from conflicting with each other.

## Merging external PRs (maintainers)

Add the changelog entry from the PR description in a follow-up commit on `main`, or as a maintainer edit on the PR branch before merging. Also add or update the contributor's line in [CONTRIBUTORS.md](CONTRIBUTORS.md) at merge, following the criteria at its top. Keep the three `CHANGELOG.md` copies identical: edit the root file, then run `npm run version:sync -- <version>` with the current version to copy it into each package (`npm run check` fails when they differ). The maintainer's own PRs update `CHANGELOG.md` in the same change.

## Development

```sh
npm ci
npm run validate
```

On macOS, run `TMPDIR=/private/tmp npm run validate` to give the tests a short, canonical temporary path for Unix sockets.

`npm ci` links the workspace packages into `node_modules`, so `pi-pelegate` imports `@jszaday/pelegate` from the checkout. `npm run validate` runs the format check, typecheck, lint, the architecture checks (`npm run check`: numeric literals, the layer table and package boundary, deferred-work tags, and lockstep versions and license files) and the tests of both packages, in an environment isolated from any real `hc` core. After changing the settings schema run `npm run docs:settings`; after changing the CLI command table run `npm run docs:cli`. Set every package's version together with `npm run version:sync -- <version>` (it also rewrites the exact `@jszaday/pelegate` pin in `pi-pelegate`); `npm run check` fails when they disagree. `@jszaday/pi-pelegate@0.1.0` is the older single-package layout and 0.3.0 is the first release of the two-package layout; after `version:sync` run `npm install` so the lockfile follows. Publish `@jszaday/pelegate` before `@jszaday/pi-pelegate` (#84). `npm run pack:smoke` packs both packages, installs the tarballs into an empty directory and runs the installed CLI. CI runs `npm run validate` and the pack checks on Linux with Node 22.19.0 and 24 for every pull request and push to `main`. A separate advisory macOS job runs `npm run validate` on Node 24; its failures do not block a merge.

### Test standards

Write tests to the standards in [`docs/design.md`](docs/design.md) §7 (portable fixtures, the fault the assertion names, fake clocks, short temp roots for sockets). CI also runs `npm run validate` on macOS as an advisory job: if it fails where Linux passes, fix the test's portability rather than ignoring it.

### Publishing a release (maintainers)

Publish the packed tarball of `@jszaday/pelegate`, never its directory: `npm publish` of a directory uploads the source `package.json`, whose `exports` name `src/**/*.ts` files the tarball does not ship, so the registry metadata would disagree with the package (#219). A `prepublishOnly` guard refuses the directory. Publish `@jszaday/pelegate` before `@jszaday/pi-pelegate` (#84), after `npm run validate` and `npm run pack:smoke` pass:

```sh
npm pack -w @jszaday/pelegate --pack-destination <dir>
npm publish <dir>/jszaday-pelegate-<version>.tgz
npm publish -w @jszaday/pi-pelegate
```

`prepack` creates `<dir>` if it is missing. If a pack fails after `prepack` has run, `packages/pelegate/package.json` is left rewritten and `npm run check` stops at the leftover `package.json.pre-pack`; run `node ../../scripts/pack-rewrite.ts postpack` in `packages/pelegate` to restore it, then pack again.

Do not pass `--ignore-scripts` to a directory publish: it skips the guard, and the registry would get the source manifest. `pi-pelegate` ships its TypeScript with no `exports`, so its directory publish is correct.

### Performance regression check

`npm run bench -- --base TREE_A --head TREE_B` compares two checkouts of any commits (each a path to a repository root; `git worktree add --detach DIR SHA` makes one) and exits 0 when no regression is flagged, 1 when one is, and 2 on a usage error or a scenario that fails to run. Work counters decide. Each scenario runs once per tree in a fresh process and counts, per unit of work, every call to a function of `node:fs` and `node:fs/promises` under its own name (`readFileSync`, `openSync`, `promises.readFile`, `chmodSync`, ...), the watch callbacks and the store scans. Scenarios include `peer-burst` (delivering a burst of peer messages with held receipts, per message), `status-read` (reading a mailbox view with many processed records, per read), and four owner status scenarios that count the files the tracker reads, by kind (`read.state`, `read.record`, `read.processed`), and report wall time that is shown and not judged: `status-scan-idle` (32 idle children, per periodic scan), `status-reload-burst` (one child's state write among 32, per reload), `status-reload-named` (the same write named through `noteMailboxChange(mailbox)`, as the change journal names it, #280) and `status-reload-records` (one unfinished child with 300 records, per reload). A short CPU timing of the peer burst, alternating base and head inside one process tree, only confirms: it flags a median ratio above 1.1 when the interquartile ranges of base and head CPU times also separate, and repeats until that is settled or a cap is hit. A tree is loaded as it is, so old commits work; a scenario whose modules a tree lacks reports n/a. `npm run bench -- --tree TREE` prints the counters of one tree. Add `--out FILE` for JSON, `--scenario NAME` for one scenario, `--no-timing` to skip timing, `--scenarios DIR` to use another scenario directory. `test/bench.test.ts` checks that every fs function is counted and that a crash exits 2. The `test/bench-smoke-<family>.test.ts` files run every scenario once at a tiny size (`--smoke`), one file per scenario family (`test/support/bench-smoke.ts`), so that a scenario that broke fails the test suite; a scenario whose name starts with no listed family prefix runs in `test/bench-smoke-other.test.ts`.

The `journal-sparse-poll` and `journal-sparse-watch` scenarios (#275) run a real owner session over a historical tree of finished agents with a few active ones, the shape the mailbox change journal is for, in the tree's own discovery mode: `scan` before the journal, `journal` since #320 removed scan mode, and either on a tree in between that has the `journal.mode` setting (in `journal` mode the poll scenario needs a window of whole multiples of `journal.reconcileMs`; the default window, 60000 ms, is one), and are the baseline its owner side is measured against (`docs/design-mailbox-journal.md`, section 12.9). Their parameters come from JSON in `PELEGATE_BENCH_SPARSE` (for example `{"idle":1024,"records":8,"active":2}`; `mode` names a mode other than the tree's own, and a tree without it reports n/a), which `npm run bench` passes to every child. `node scripts/bench/sparse-history-report.ts --tree TREE [--node BIN] [--idle 0,256,1024] [--modes own] [--detectors poll,watch] [--runs 5] [--params JSON] [--out FILE]` runs them over a grid, one fresh process per run, and prints the median and spread of the counters per tick or per write, the journal alerts' counters of the poll scenario in journal mode, the writes not discovered within each scenario's bound, the write-to-discovery latency over the writes discovered (with their count) and, for `metaOps`, `readdirSync`, `statSync` and `read.state`, the intercept and slope against the idle mailbox count. `test/bench-sparse-history.test.ts`, `test/bench-sparse-history-watch.test.ts` and `test/bench-sparse-history-journal.test.ts` run them at smoke size, with checks of what they measure, so the journal smoke shard (`test/bench-smoke-journal.test.ts`) leaves them out rather than run them twice. The gate that set the `journal.mode` default (#281) compared against a scan-mode owner and was removed with scan mode in #320; its last result is in `docs/design-mailbox-journal.md`, section 12.6.

The output has one row per counter: `base` and `head` are per unit of work, `ratio` is head divided by base, and `inf` means base is 0 and head is above 0. A compare takes seconds, not minutes. Run it once per version you support, with both sides under the same pinned cores (for example `taskset -c 2,3 npm run bench -- ...`) and while the machine is otherwise quiet. Tolerance: a counter regresses when head exceeds base by more than the larger of 10% of base and 0.1 per unit. Every counter of the scenarios then in the suite was identical over three runs of each scenario on two trees on Node 22 and 24, so the 10% is a margin for watch-event coalescing under load, not a measured spread (the later `journal-sparse-watch` counters can differ by about one call per write between runs, for the same reason); the 0.1 stops a one-off call from flagging. The verdict is blind below that margin: one extra read per status read (about 0.5% of that scenario) passes. The suite catches per-record and per-write regressions, not small constant ones.
