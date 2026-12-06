#!/usr/bin/env bash
# Admit only the exact clean checkout before producing or consuming CI evidence.
set -euo pipefail
export GIT_NO_REPLACE_OBJECTS=1
[[ $# == 1 && "$1" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full lowercase candidate SHA" >&2; exit 1; }
head="$(git rev-parse --verify HEAD)"
[[ "$head" == "$1" ]] || { echo "Candidate SHA mismatch" >&2; exit 1; }
# Git status can omit paths marked assume-unchanged or skip-worktree.
index="$(git ls-files -v)"
if [[ "$index" =~ (^|$'\n')[a-zS][[:blank:]] ]]; then
  echo "Candidate index conceals tracked paths" >&2
  exit 1
fi
status="$(git -c core.fsmonitor=false -c core.ignorestat=false status --porcelain=v1 --untracked-files=all --ignore-submodules=none)"
[[ -z "$status" ]] || { echo "Candidate checkout is dirty" >&2; exit 1; }
