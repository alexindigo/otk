#!/usr/bin/env bash
# SPDX-License-Identifier: LGPL-3.0-only
set -euo pipefail
cd -- "$(git rev-parse --show-toplevel)"
source scripts/tests/state-lint-container.sh
source scripts/tests/visual-hook.sh

if [[ ${1:-} == --visual-image ]]; then
  state_rootless
  state_stage "$(git write-tree)"
  image=$(visual_image "$stage/src")
  podman --remote=false image exists "$image" || podman --remote=false build --http-proxy=false \
    --layers --tag "$image" --file "$stage/src/scripts/tests/visual-hook.Containerfile" "$stage/src"
  printf 'OTK visual hook image: %s\n' "$image"
  exit
fi

configured=$(git config --get-all core.hooksPath || :)
[[ -z $configured || $configured == .githooks ]] || state_die "Existing core.hooksPath ($configured); integrate the OTK hook without replacing it."
if [[ -z $configured ]]; then
  hooks=$(git rev-parse --git-path hooks)
  for hook in "$hooks"/*; do
    [[ ! -x $hook || -d $hook || $hook == *.sample ]] || state_die "Existing hook ($hook); integrate the OTK hook without replacing it."
  done
fi

state_rootless
state_cache_seed
.githooks/pre-commit
git config --local core.hooksPath .githooks
printf 'OTK pre-commit installed for this repository.\n'
