#!/usr/bin/env bash
# SPDX-License-Identifier: LGPL-3.0-only
# Sourced by the installer and Git hook. Never run Deno on the host.
state_image=docker.io/denoland/deno:2.9.6@sha256:2014dc167ece617ef7e7ba40631ac2234c59e75ce693e7cc2dc2602b3c87859d
state_cache=otk-state-lint-deno-2.9.6

state_die() {
  printf 'state-lint: %s\n' "$*" >&2
  exit 1
}

state_rootless() {
  [[ $EUID != 0 ]] && [[ $(podman --remote=false info --format '{{.Host.Security.Rootless}}') == true ]] ||
    state_die 'Rootless Podman is required; enable the local user engine and run scripts/install-hooks.sh.'
}

state_cache_seed() {
  podman --remote=false image exists "$state_image" || podman --remote=false pull "$state_image"
  podman --remote=false volume exists "$state_cache" || podman --remote=false volume create "$state_cache" >/dev/null
  state_stage "$(git write-tree)"
  state_run private cache --frozen --node-modules-dir=none tests/arch/state-lint.ts
}

state_stage() {
  local tree=$1 path key value base=${TMPDIR:-${XDG_CACHE_HOME:-$HOME/.cache}}
  mkdir -p -- "$base"
  stage=$(mktemp -d "$base/otk-state-lint.XXXXXXXX")
  trap 'rm -r -- "$stage"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir "$stage/src" "$stage/scratch"
  git ls-tree -r -z --name-only "$tree" > "$stage/expected"
  # Archive honours repo attributes, including info/attributes and directory
  # exclusions. Reject any substitution, then compare the actual inventory.
  git check-attr --source="$tree" --stdin -z export-subst < "$stage/expected" > "$stage/attrs" ||
    state_die 'Cannot read staged archive attributes (requires Git 2.43 or newer).'
  while IFS= read -r -d '' path && IFS= read -r -d '' key && IFS= read -r -d '' value; do
    if [[ $value != unspecified && $value != unset ]]; then
      state_die "$key can change staged bytes: $path"
    fi
  done < "$stage/attrs"
  git archive --format=tar "$tree" | tar -xf - -C "$stage/src"
  (cd "$stage/src" && find . ! -type d -printf '%P\0' | LC_ALL=C sort -z) > "$stage/actual"
  LC_ALL=C sort -z "$stage/expected" > "$stage/sorted"
  cmp -s "$stage/actual" "$stage/sorted" || state_die 'Archive omitted staged paths (check export-ignore or gitlinks).'
  # A staged program or workspace config cannot be substituted with a symlink.
  if (cd "$stage/src" && find deno.json deno.lock tests/arch packages/ui packages/client packages/protocol core web/src -type l -print -quit) | grep -q .; then
    state_die 'Symlink in a staged lint input.'
  fi
  [[ -f $stage/src/deno.json && -f $stage/src/deno.lock && -f $stage/src/tests/arch/state-lint.ts ]] ||
    state_die 'Staged lint configuration, lockfile or scanner is missing.'
}

state_run() {
  local network=$1 cache_mode=rw
  shift
  if [[ $network == none ]]; then cache_mode=ro; fi
  podman --remote=false run --rm --pull=never --network="$network" --http-proxy=false \
    --read-only --cap-drop=ALL --security-opt=no-new-privileges --user=0:0 \
    --env HOME=/nonexistent --env DENO_DIR=/deno-cache --env TMPDIR=/scratch \
    --volume "$stage/src:/src:ro,Z" --volume "$stage/scratch:/scratch:rw,Z" \
    --volume "$state_cache:/deno-cache:$cache_mode,nocopy" --workdir=/src --entrypoint=deno \
    "$state_image" "$@"
}
