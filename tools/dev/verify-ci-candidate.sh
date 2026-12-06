#!/usr/bin/env bash
# Admit the committed tree, real staging index and checked-out content before CI evidence.
set -euo pipefail
export GIT_NO_REPLACE_OBJECTS=1
export GIT_OPTIONAL_LOCKS=0
[[ $# == 1 && "$1" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full lowercase candidate SHA" >&2; exit 1; }
head="$(git rev-parse --verify HEAD)"
[[ "$head" == "$1" ]] || { echo "Candidate SHA mismatch" >&2; exit 1; }

# The active index must represent the candidate, without hidden paths.
index="$(git ls-files -v)"
if [[ "$index" =~ (^|$'\n')[a-zS][[:blank:]] ]]; then
  echo "Candidate index conceals tracked paths" >&2
  exit 1
fi
git diff-index --cached --quiet --ignore-submodules=none "$head" --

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
proof_git read-tree --no-sparse-checkout "$head"
proof_git update-index --refresh
status="$(proof_git status --porcelain=v1 --untracked-files=all --ignore-submodules=none)"
[[ -z "$status" ]] || { echo "Candidate checkout is dirty" >&2; exit 1; }
[[ "$(git rev-parse --verify HEAD)" == "$head" ]] || { echo "Candidate HEAD changed" >&2; exit 1; }
