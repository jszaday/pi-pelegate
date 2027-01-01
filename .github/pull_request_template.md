<!--
Write for someone who has seen neither the work nor the conversation behind it.
Plain paragraphs first. No file paths in the prose: name the thing, and put its path in a footnote, like this.[^1]
These comments don't show, so they can stay or go.
-->

## Context

<!-- What was broken, wrong or missing, and why fixing it matters. Give the numbers behind it: how often, how long, how much, how many of how many. If nothing was measured, say so. Link the issue if there is one. -->

## Summary of changes

<!-- How it was fixed: one sentence, then a bullet for each change, with sub-bullets where one needs them. -->

-

## Scope

- [ ] This is one logical change, and each commit builds and passes the checks on its own.
- [ ] No drive-by changes: no unrelated cleanup, reformatting or tool churn.
- [ ] Docs are updated in the same change (or nothing documented changed). Don't edit `CHANGELOG.md`: describe the user-visible change in "Summary of changes" and a maintainer writes the entry. Deferred work is a linked issue, tagged `TODO(#<issue>)` in code.
- [ ] No new runtime dependency or build step (or it was agreed in an issue, linked above).

## Testing

<!-- For each change: covered by tests that were already there, by new ones, or run by hand — and what was not tested, and why. A docs-only change has no test to show; say that.

For every new test, and every test whose assertions changed, say how it was seen to fail: the mend taken out, or a fault planted. To take the mend out, run the test against main's source: with the change committed, put main's copy of the changed source back, run the test (it should fail), then restore. For one file:

    git checkout origin/main -- packages/pelegate/src/path/to/changed.ts
    node --experimental-test-module-mocks --import=./scripts/test-env.mjs --test --test-timeout=10000 "packages/pelegate/src/path/to/changed.test.ts"
    git checkout HEAD -- packages/pelegate/src/path/to/changed.ts

- FAIL at the test's own claim: seen to fail. If it fails in a setup or cleanup, or because a wait ran out, read why first.
- ERROR: read why. If it is the fault you mended, seen to fail; if the failure is elsewhere, it says nothing, so plant a fault.
- ok: not seen to fail. Plant a fault, or say why it passes.
- skipped: not tried (for example, it needs `hc` or `pi`), and why.
-->

-

## Checks

<!-- Which did you run? Say what skipped and why; a skip is not a pass. -->

- [ ] `npm run validate`
- [ ] Smoke test (`PELEGATE_SMOKE=1 npm run smoke`, needs `pi` and `hc`), or "not run, because":

## Notes for reviewers

<!-- Caveats, open questions, behavior you chose not to change, anything that skipped. Scrub tokens, keys and personal paths from any pasted output.

Hidden details, only for what isn't obvious — why it wasn't done another way, how to reproduce a number or a result — go here, one block per detail, with a heading that says what is inside:

<details>
<summary><b>Why not done another way</b></summary>

What else was considered or tried, and what spoke against it.

</details>
-->

<!-- Footnotes: one line for each path, at the very end, outside this comment:
[^1]: `path/to/the/file`
-->
