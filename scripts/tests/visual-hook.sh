#!/usr/bin/env bash
# SPDX-License-Identifier: LGPL-3.0-only
# Shared by the normal Git hook and its visual-only replay; no host build or browser.
visual_image() {
  local identity
  identity=$(cd "$1" && sha256sum scripts/tests/visual-hook.Containerfile deno.lock tests/browser/package-lock.json packaging/opencode-pty.json | sha256sum)
  printf 'localhost/otk-visual-hook:%s\n' "${identity%% *}"
}

# These are the programs the capture launches. Deno follows their imports,
# including workspace exports, without running the programs or fetching packages.
visual_capture_graphs() {
  local source=$1 output=$2 entry
  shift 2
  mkdir -- "$output"
  for entry in scripts/tests/browser.ts tests/support/fixture-controller.ts \
      tests/browser/playwright.visual.config.ts "$source"/tests/browser/visual/*.spec.ts; do
    entry=${entry#"$source"/}
    "$@" info --no-remote --no-npm --no-lock --node-modules-dir=none --json "$entry" \
      > "$output/${entry//\//_}.json" || return
  done
}

visual_hook() {
  local input=${1:-} candidate base verdict image file started=$SECONDS
  candidate=$(git write-tree)
  base=$(git rev-parse HEAD)
  if [[ -z $input ]]; then
    state_stage "$candidate"
    input=$stage
  fi
  visual_capture_graphs "$input/src" "$input/visual-graphs" state_run none || return
  verdict=$(python3 "$input/src/scripts/tests/visual-git.py" "$PWD" "$base" "$candidate" \
    "$input/visual-input" "$input/visual-graphs" /src) || return
  if [[ $verdict == skip ]]; then
    printf 'visual-hook: staged visual inputs unchanged\n'
    return
  fi
  image=$(visual_image "$input/src")
  state_podman image exists "$image" || {
    printf 'visual-hook: warm image missing; run scripts/install-hooks.sh --visual-image\n' >&2
    return 1
  }
  local evidence_base=${XDG_CACHE_HOME:-$HOME/.cache}/otk/visual-hook evidence
  if state_is_remote; then
    evidence_base="$(git rev-parse --path-format=absolute --git-dir)/otk-visual-hook"
  fi
  mkdir -p -- "$evidence_base"
  evidence=$(mktemp -d "$evidence_base/run.XXXXXXXX")
  mkdir "$evidence/work" "$evidence/home" "$evidence/tmp"
  local status=0
  state_podman run --rm --init --pull=never --network=none --http-proxy=false \
    --read-only --cap-drop=ALL --security-opt=no-new-privileges --user=0:0 \
    --pids-limit=1024 --memory=8g --memory-swap=8g --cpus=8 --shm-size=512m \
    --env HOME=/output/home --env TMPDIR=/output/tmp --env XDG_DATA_HOME=/output/home/data \
    --env SHELL=/bin/bash --env NO_COLOR=1 --env TERM=dumb \
    --env OTK_TEST_OPENCODE=/usr/local/bin/opencode --env OTK_TEST_VERSION=2.2.6 \
    --env OTK_TEST_GUEST=podman-precommit --env OTK_VISUAL_HOOK=1 \
    --volume "$input/src:/staged:ro,Z" --volume "$input/visual-input:/inputs:ro,Z" \
    --volume "$evidence:/output:rw,Z" --workdir=/output/work --entrypoint=/bin/bash \
    "$image" -euo pipefail -c '
      cp -a /staged/. .
      cp -a /opt/visual/build .
      ln -s /opt/visual/browser/node_modules tests/browser/node_modules
      export OTK_VISUAL_INPUT=/inputs/input.json
      read -r OTK_VISUAL_INPUT_SHA256 _ < <(sha256sum "$OTK_VISUAL_INPUT")
      export OTK_VISUAL_INPUT_SHA256
      export OTK_TEST_BASE=$1 OTK_VISUAL_CANDIDATE=$2 OTK_VISUAL_TRACKED=$3
      deno task build:web
      export OTK_TEST_TRACKED_SOURCE=$OTK_VISUAL_TRACKED
      deno task test:visual --record-web
      exec deno task test:visual ${4:+"$4"}
    ' visual-hook "$base" "$candidate" "${verdict%% *}" "${verdict#* }" >"$evidence/hook.log" 2>&1 || status=$?
  if [[ -d $evidence/work/.test-state/runs ]]; then
    mv -- "$evidence/work/.test-state/runs" "$evidence/runs"
  fi
  rm -r -- "$evidence/work" "$evidence/home" "$evidence/tmp"
  if ((status)); then
    grep -E 'Visual check|^Error:' "$evidence/hook.log" | cut -c1-2000 >&2 || :
  fi
  printf 'visual-hook: exit=%s elapsed=%ss evidence=%s\n' "$status" "$((SECONDS-started))" "$evidence"
  return "$status"
}
