# Working on pelegate

pelegate runs delegated child agents in herdr-core (`hc`) terminals and carries messages between them through a file mailbox. This repository is an npm-workspaces monorepo with two packages released at one version: `packages/pelegate` (npm `pelegate`: the host-neutral runtime, the `pelegate` CLI, and the experimental Claude Code integration) and `packages/pi-pelegate` (npm `@jszaday/pi-pelegate`: the extension for the [pi coding agent](https://github.com/earendil-works/pi)), which depends on `pelegate` at the exact same version. The private root carries the shared tooling and a `pi` field pointing into `packages/pi-pelegate`, so a git install of the repository still loads the extension. This file holds the rules specific to this repository. General engineering conduct (tone, git hygiene, testing discipline, reporting) is not repeated here. Follow your global instructions if you have them, and `.github/pull_request_template.md` either way. Where this file and `docs/design.md` overlap, the design doc is the source of truth and this file points to it.

## What pelegate is for

- **Delegation you can leave unattended.** Every feature is judged by whether it makes an agent tree more trustworthy to run without watching it, without making it less convenient to use. Safety that gets in the way is a defect, and so is convenience that hides work or loses it.
- **A neutral core, with hosts at the edge.** A host is the coding harness pelegate runs inside. pi is the first host, not pelegate's identity. Logic that would be the same under another harness belongs in `packages/pelegate`, which may not import pi or anything from `packages/pi-pelegate`. pi types and wording belong only in `packages/pi-pelegate`, in the layers that `scripts/layers.config.ts` allows them in: pi adapters, commands, ui and the pi composition roots (the entry points that wire everything together, `docs/design.md` §2.5). Other harnesses get adapters in `packages/pelegate`; Claude Code support ships there as experimental until its direction is settled (issue #3).
- **Unopinionated defaults.** The built-in agent definitions are blanks to disable or replace, not a workflow. Never ship defaults that assume a tool set, a commit style, or the presence or absence of another extension.
- **Standalone and composable.** pelegate works on its own, and so does every extension it integrates with. When the other side is absent, behavior is exactly what it was without the integration.

## Red lines

These are seams: boundaries between parts of the system that other code relies on. Crossing one needs an issue and an agreed design change first, not a workaround.

1. **Layer table.** `scripts/layers.config.ts` defines which layer may import what, and which package may depend on which, and `npm run check` enforces it (`docs/design.md` §2.1). Every file must belong to a layer, so a new directory means a new entry in that table, decided deliberately. `process.env` is read only in `adapters/` and the composition roots. `ports/` is types only.
2. **No imports between extensions.** Integration with another extension goes only through its documented, versioned contract on pi's in-process event bus, `pi.events`. The contract is owned by the extension that publishes it. Today the only one is [pi-bg](https://github.com/jszaday/pi-bg), which runs background shell tasks; its contract (`pi-bg:task`, `pi-bg:query`, `pi-bg:wake`) is documented in pi-bg's DESIGN.md, and the shared direction in issue #6. Consumers query lazily, at `session_start` or later, never at factory time. They ignore unknown versions and kinds, never throw from a handler, and treat no reply as "absent". Each side tests against the contract's shape: a stub that serves the documented shape (so drift fails a test), plus negative controls such as no reply and an unknown version. Features go on the side that owns the concern: process and task lifecycle in pi-bg, agent-tree lifecycle in pelegate.
3. **The mailbox is the only message transport.** Never paste text into another session's terminal (`hc send`/`terminal.send`). A contract test forbids it (`docs/prior-art.md`, FM-10; `docs/design.md` §1 and §4.3).
4. **hc owns terminal truth.** Liveness and activity come from hc. Never infer them by parsing a screen or argv (`docs/design.md` §4). When hc lacks something pelegate needs, file it upstream and track it here. Don't build a local workaround that second-guesses hc. If the feature is blocked meanwhile, record it as a not-planned issue with the trigger to reopen.
5. **No killing by guess.** Limits end in an interrupt and a notice that asks the owner to look, never an automatic kill (`docs/prior-art.md`, R9). Never kill or remove by terminal id across cores (R17). Every cleanup action carries its run id and re-checks identity before acting (`docs/prior-art.md`, idea 11). That includes signalling a process directly: prove it is the intended child, for example by its run id, and fall back to hc when you can't.
6. **No tunable numbers in code.** Timeouts, limits and sizes are settings in the typed settings schema. `npm run check` rejects other literals (`docs/design.md` §7). A true protocol constant needs a `// pelegate-protocol: <reason>` annotation. `docs/settings.md` is generated by `npm run docs:settings`; never edit it by hand.
7. **No new runtime dependency or build step** without an agreed issue (`.github/pull_request_template.md`). The one build step is `pelegate`'s pack-time `tsc` emit (#60): the repository runs `.ts` source directly, and only the packed tarball points at `dist/`. Keep it that way, so git installs need no build.

## How work is done here

- **Gate on `npm run validate`.** It is exactly what CI runs: format check, typecheck, lint with warnings as errors, `npm run check` and the tests. Running the scripts one by one is not the same gate.
- **Tests never touch a live hc.** The test environment isolates `HC_*` and refuses a non-temporary socket. The smoke tests are opt-in (`PELEGATE_SMOKE=1`) and run against a private hc core. Keep it that way.
- **Flakes are bugs until shown otherwise.** Reproduce alone and under load, find the cause, and fix it (in product code if users can hit it). Don't raise a timeout, skip a Node version or rerun until green. File an issue for anything you can't fix in the change at hand.
- **Deferred work is an issue.** File a GitHub issue with a priority label (`p2`, `p3`) and an area label: its current behavior, why it matters, the trigger to act, and a source breadcrumb. Leave a `TODO(#<issue>)` at the exact spot in code. `npm run check` fails on any other `TODO(...)` form, and on a `TODO.md` file.
- **Docs move with the code.** Update `docs/` and the Unreleased section of `CHANGELOG.md` (Keep a Changelog; mark breaking changes) in the same change.
- **Issues first, then stable draft PRs.** Work from the simplest change outward, and stack PRs when one depends on another. Open a draft PR only once its shape is unlikely to change, to keep GitHub churn low. When you find a real bug along the way, file it and fix it rather than leaving a note.
- **The repository is public.** Issues, PRs and commit text contain no local paths, session ids, machine details or secrets, and they state only results that were verified.
- **Cross-project direction** for pelegate and pi-bg is tracked in issue #6, including the shared lifecycle model borrowed from [pomtree](https://github.com/pomtrees/pomtree).

## Where things are written down

- `docs/design.md`: architecture, layers, the hc integration, the settings model, the test strategy, risks and open questions.
- `docs/prior-art.md`: known failure modes (FM-nn) and the decisions that guard against them (Rnn).
- `docs/tools.md` and `skills/pelegate-guide/`: the tool surface. A parity test checks their tool names against the registry.
- GitHub issues: deferred work, labelled by priority and area. Code sites point at them with `TODO(#<issue>)`.
- `NOTICE`: provenance. Files derived from pi-herdsman keep their attribution header.
