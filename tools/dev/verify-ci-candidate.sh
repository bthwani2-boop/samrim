#!/usr/bin/env bash
# Admit the actual checkout, committed tree, native staging index and working content.
set -euo pipefail
[[ $# == 1 && "$1" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full lowercase candidate SHA" >&2; exit 1; }
candidate="$1"

# Ambient Git selectors/configuration must not substitute a different index,
# repository, object store or worktree for the candidate used by CI.
while IFS= read -r name; do
  case "${name^^}" in GIT_*) unset -v "$name";; esac
done < <(compgen -e)
export GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0

checkout="$(pwd -P)"
admit_candidate() {
  local top head index
  top="$(git rev-parse --show-toplevel)"
  [[ "$(cd -- "$top" && pwd -P)" == "$checkout" ]] || { echo "Wrong candidate checkout" >&2; return 1; }
  head="$(git rev-parse --verify HEAD)"
  [[ "$head" == "$candidate" ]] || { echo "Candidate SHA mismatch" >&2; return 1; }
  index="$(git ls-files -v)"
  if [[ "$index" =~ (^|$'\n')[a-zS][[:blank:]] ]]; then
    echo "Candidate index conceals tracked paths" >&2
    return 1
  fi
  git diff-index --cached --quiet --ignore-submodules=none "$candidate" --
}
admit_candidate

# A fresh native index has no previous stat cache. Refreshing it verifies
# the worktree against the committed tree even when size and mtime agree
# with stale entries in the active index. Never modify the active index.
scratch="$(mktemp -d)"
trap 'rm -f -- "$scratch/index" "$scratch/index.lock"; rmdir -- "$scratch"' EXIT
proof_git() {
  GIT_INDEX_FILE="$scratch/index" git \
    -c core.fsmonitor=false -c core.ignorestat=false -c core.untrackedCache=false \
    -c core.splitIndex=false -c core.sparseCheckout=false -c index.sparse=false "$@"
}
proof_git read-tree --no-sparse-checkout "$candidate"
proof_git update-index --refresh
status="$(proof_git status --porcelain=v1 --untracked-files=all --ignore-submodules=none)"
[[ -z "$status" ]] || { echo "Candidate checkout is dirty" >&2; exit 1; }
admit_candidate
