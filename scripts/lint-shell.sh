#!/usr/bin/env bash
# CI only (also runnable locally): lint the shell scripts the repository ships or runs for portability.
#   scripts/lint-shell.sh            every tracked file named *.sh or starting with a shell shebang
#   scripts/lint-shell.sh <file>...  exactly these files
# Two checks. shellcheck runs on each file, in the dialect of its shebang, so a `#!/bin/sh` file is held to
# POSIX sh. Then a denylist rejects flags that GNU tools have and the macOS (BSD) ones lack, to catch incompatible flags even on Linux: readlink -f, sed -i without an attached suffix, date -d, grep -P, xargs -r. A line
# that must keep one carries a trailing `# portable-ok: <reason>`. This file is exempt from the denylist,
# which has to spell the flags out. Needs shellcheck (preinstalled on GitHub's ubuntu runners).
set -euo pipefail

if ! command -v shellcheck > /dev/null; then
  echo "lint-shell: shellcheck is not installed. Install it (apt install shellcheck, brew install shellcheck) and rerun." >&2
  exit 2
fi

if [ "$#" -gt 0 ]; then
  files=("$@")
else
  files=()
  while IFS= read -r path; do
    case "$path" in
      *.sh) files+=("$path") ;;
      *) if head -n 1 "$path" 2> /dev/null | grep -E '^#!.*[/ ](ba|da|z|k)?sh([[:space:]]|$)' > /dev/null; then files+=("$path"); fi ;;
    esac
  done < <(git ls-files)
  if [ "${#files[@]}" -eq 0 ]; then
    echo "lint-shell: found no shell scripts, but the repository ships some. Check that this runs from the repository root inside a git checkout." >&2
    exit 1
  fi
fi

# "regex<TAB>advice", extended regexes over a single line. Flags are matched only in the run of option
# tokens right after the command, so a later argument that happens to look like a flag is not a hit.
opts='(-[^[:space:]]+[[:space:]]+)*'
denylist=(
  $'readlink[[:space:]]+'"$opts"$'(-[A-Za-z]*f|--canonicalize)([[:space:]]|$)\tmacOS readlink has no -f; resolve with `cd -P` and `pwd -P`, or a small loop over `readlink` without flags'
  $'(^|[^[:alnum:]_.-])sed[[:space:]]+([^|;&]*[[:space:]])?(-[A-Za-z]*i|--in-place)([[:space:]]|$)\tsed -i (also -ri, --in-place, after other arguments) needs an attached suffix (-i.bak) to run on both GNU and BSD sed; write to a temp file and mv instead'
  $'date[[:space:]]+'"$opts"$'(-d|--date)([[:space:]=]|$)\tdate -d is GNU only; compute the time in the program that needs it, or use node'
  $'grep[[:space:]]+'"$opts"$'(-[A-Za-z]*P|--perl-regexp)([[:space:]]|$)\tgrep -P is GNU only; use grep -E'
  $'xargs[[:space:]]+'"$opts"$'(-[A-Za-z0-9]*r|--no-run-if-empty)([[:space:]]|$)\txargs -r is GNU only (BSD xargs already skips empty input); drop it or guard with a test'
)

status=0
for file in "${files[@]}"; do
  # SC1007 is excluded: `CDPATH= cd -- ...` is the standard way to run cd without the user's CDPATH, and the
  # plugin launcher uses it on purpose.
  if ! shellcheck --exclude=SC1007 "$file"; then status=1; fi
  if [ "$file" -ef "$0" ]; then continue; fi
  for entry in "${denylist[@]}"; do
    regex=${entry%%$'\t'*}
    advice=${entry#*$'\t'}
    # Comment-only lines and lines marked portable-ok are not code that runs.
    while IFS= read -r hit; do
      echo "$file:${hit%%:*}: $advice" >&2
      status=1
    done < <(grep -nE "$regex" "$file" | grep -vE '^[0-9]+:[[:space:]]*#' | grep -v 'portable-ok:' || true)
  done
done

if [ "$status" -ne 0 ]; then
  echo "lint-shell: found portability problems in the scripts above. Fix them, or mark a deliberate use with '# portable-ok: <reason>'." >&2
  exit 1
fi
echo "lint-shell: ${#files[@]} shell script(s) clean"
