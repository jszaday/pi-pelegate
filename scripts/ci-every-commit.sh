#!/usr/bin/env bash
# CI only: run the repository gate at every commit of a pull request except the tip, so a series stays
# bisectable (the validate job already covers the tip). Run from a copy outside the checkout, because
# checking out an older commit replaces the files of this one while bash is still reading it.
#
#   BASE_SHA=<base> HEAD_SHA=<head> scripts/ci-every-commit.sh
#
# Environment: BASE_SHA and HEAD_SHA (required); BASE_REF (optional, the base branch name, preferred over BASE_SHA); EVERY_COMMIT_MAX, the most commits to check (a series
# longer than that is reported and skipped, not failed); GATE_CMD, default `npm run validate`;
# INSTALL_CMD, default `npm ci`, run again only when a package manifest or the lockfile differs from the
# last install. Every failing commit is listed at the end; the exit code is 1 when any failed.
set -euo pipefail
base=${BASE_SHA:?BASE_SHA is not set: pass the base commit of the pull request}
head=${HEAD_SHA:?HEAD_SHA is not set: pass the head commit of the pull request}
max=${EVERY_COMMIT_MAX:-30}
gate=${GATE_CMD:-npm run validate}
install=${INSTALL_CMD:-npm ci}

summary() {
  echo "$1"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "$1" >> "$GITHUB_STEP_SUMMARY"; fi
}

# From the merge base with the base branch's current tip when BASE_REF names it (origin/<BASE_REF>, fetched
# by the checkout), else with BASE_SHA. The commit the event recorded can be an older tip of the base branch
# than the one the PR was rebased onto, and its range would then include commits that are not the PR's.
if [ -n "${BASE_REF:-}" ]; then
  base=$(git rev-parse --verify --quiet "refs/remotes/origin/$BASE_REF") || {
    echo "ci-every-commit: origin/$BASE_REF is not fetched, so the range cannot start from the base branch tip. Check out with fetch-depth: 0, or unset BASE_REF to use BASE_SHA." >&2
    exit 2
  }
fi
fork=$(git merge-base "$base" "$head")
revisions=$(git rev-list --reverse "$fork..$head") || {
  echo "ci-every-commit: could not enumerate commits in $fork..$head. Check that the repository history is available." >&2
  exit 2
}
commits=()
while IFS= read -r sha; do
  if [ -n "$sha" ]; then commits+=("$sha"); fi
done <<< "$revisions"
total=${#commits[@]}
if [ "$total" -eq 0 ]; then
  echo "ci-every-commit: no commits in the pull request. Check that BASE_SHA and HEAD_SHA identify the intended range." >&2
  exit 2
fi
if [ "$total" -eq 1 ]; then
  summary "Every-commit gate: $total commit in the pull request; the validate job already covers the tip."
  exit 0
fi
if [ "$total" -gt "$max" ]; then
  echo "::warning title=Every-commit gate skipped::$total commits exceed the cap of $max, so earlier commits were not checked. Split the pull request, or raise EVERY_COMMIT_MAX in .github/workflows/ci.yml for this one."
  summary "Every-commit gate skipped: $total commits exceed the cap of $max."
  exit 0
fi

failed=()
installed=""
# The tip (the last commit) is the validate job's.
for sha in "${commits[@]:0:total-1}"; do
  subject=$(git log -1 --format=%s "$sha")
  git -c advice.detachedHead=false checkout --quiet --detach "$sha"
  # Blob ids of the lockfile and every package manifest: equal keys mean the installed tree is still right.
  tree=$(git ls-tree -r "$sha") || {
    echo "ci-every-commit: could not enumerate manifests at $sha. Check that the commit tree is available." >&2
    exit 2
  }
  key=$(printf '%s\n' "$tree" | awk -F '\t' '$2 ~ /^package(-lock)?\.json$|^packages\/[^\/]+\/package\.json$/' | git hash-object --stdin)
  echo "::group::$sha $subject"
  if [ "$key" != "$installed" ] && ! bash -c "$install"; then
    # Name the commit and go on: one broken install must not leave the later commits ungated.
    echo "::error title=Install fails at an earlier commit::install fails at $sha ($subject): \`$install\` exited non-zero. Fix the manifest or lockfile in that commit."
    failed+=("$sha $subject (install fails)")
    installed=""
    echo "::endgroup::"
    continue
  fi
  installed=$key
  if bash -c "$gate"; then
    echo "gate passed at $sha"
  else
    echo "::error title=Gate fails at an earlier commit::$sha ($subject) fails \`$gate\`. Fix it in that commit (git rebase --exec) so the series bisects."
    failed+=("$sha $subject")
  fi
  echo "::endgroup::"
done

checked=$((total - 1))
if [ "${#failed[@]}" -gt 0 ]; then
  summary "Every-commit gate: ${#failed[@]} of $checked earlier commits fail \`$gate\`:"
  for line in "${failed[@]}"; do summary "- $line"; done
  exit 1
fi
summary "Every-commit gate: all $checked earlier commits pass \`$gate\` (the tip is covered by the validate job)."
