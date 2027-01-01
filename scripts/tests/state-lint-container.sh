#!/usr/bin/env bash
# SPDX-License-Identifier: LGPL-3.0-only
# Sourced by the installer and Git hook. Never run Deno on the host.
state_image=docker.io/denoland/deno:2.9.6@sha256:2014dc167ece617ef7e7ba40631ac2234c59e75ce693e7cc2dc2602b3c87859d
state_cache=otk-state-lint-deno-2.9.6

state_die() {
  printf 'state-lint: %s\n' "$*" >&2
  exit 1
}

state_is_remote() {
  [[ ${CONTAINER_HOST:-} == unix://* ]] && [[ -S ${CONTAINER_HOST#unix://} ]]
}

state_podman() {
  if state_is_remote; then
    podman --remote "$@"
  else
    podman --remote=false "$@"
  fi
}

state_rootless() {
  [[ $EUID != 0 ]] && [[ $(state_podman info --format '{{.Host.Security.Rootless}}') == true ]] ||
    state_die 'Rootless Podman is required; enable the local user engine and run scripts/install-hooks.sh.'
}

state_cache_seed() {
  state_podman image exists "$state_image" || state_podman pull "$state_image"
  state_podman volume exists "$state_cache" || state_podman volume create "$state_cache" >/dev/null
  state_stage "$(git write-tree)"
  state_run private cache --frozen --node-modules-dir=none tests/arch/state-lint.ts
}

state_check_attrs() {
  local tree=$1 attr_repo=$stage/attr-check info attributes ignorecase="" entry header oid name
  if git check-attr --source="$tree" --stdin -z export-subst < "$stage/expected" > "$stage/attrs" 2>/dev/null; then
    return
  elif [[ $? != 129 ]]; then
    return 1
  fi

  info=$(git rev-parse --path-format=absolute --git-path info/attributes) || return
  if git config --null --path --get core.attributesFile > "$stage/core-attributes"; then
    IFS= read -r -d '' attributes < "$stage/core-attributes" || return
    if [[ -n $attributes && $attributes != /* ]]; then attributes=$PWD/$attributes; fi
  elif [[ $? == 1 ]]; then
    attributes=${XDG_CONFIG_HOME:-$HOME/.config}/git/attributes
  else
    return 1
  fi
  if ignorecase=$(git config --type=bool --get core.ignorecase); then
    :
  elif [[ $? == 1 ]]; then
    ignorecase=false
  else
    return 1
  fi

  # A Git hook can inherit paths to the original repository and index.
  git rev-parse --local-env-vars > "$stage/git-env" || return
  local -a attr_git=(env)
  while IFS= read -r name; do
    attr_git+=(-u "$name")
  done < "$stage/git-env"
  attr_git+=(git -C "$attr_repo")

  mkdir -p -- "$attr_repo/.git/info" || return
  "${attr_git[@]}" init -q --template= || return
  if [[ -e $info ]]; then
    cp -- "$info" "$attr_repo/.git/info/attributes" || return
  fi

  # Extract raw attribute blobs into the isolated index. Git 2.39's archive
  # reads attributes from blobs too; a working-tree file can parse differently.
  git ls-tree -r -z "$tree" > "$stage/attr-tree" || return
  while IFS= read -r -d '' entry; do
    name=${entry#*$'\t'}
    [[ ${name##*/} == .gitattributes ]] || continue
    header=${entry%%$'\t'*}
    [[ $header == *' blob '* ]] || continue
    oid=$(git cat-file blob "${header##* }" | "${attr_git[@]}" hash-object -w --stdin) || return
    printf '%s %s\t%s\0' "${header%% *}" "$oid" "$name" || return
  done < "$stage/attr-tree" > "$stage/attr-index" || return
  "${attr_git[@]}" update-index -z --index-info < "$stage/attr-index" || return
  "${attr_git[@]}" -c "core.attributesFile=$attributes" -c "core.ignorecase=$ignorecase" \
    check-attr --stdin -z export-subst < "$stage/expected" > "$stage/attrs"
}

state_stage() {
  local tree=$1 path key value base=${TMPDIR:-${XDG_CACHE_HOME:-$HOME/.cache}}
  if state_is_remote; then
    # The remote engine must see the staging directory at the same path.
    base="$(git rev-parse --path-format=absolute --git-dir)/otk-pre-commit"
  fi
  mkdir -p -- "$base"
  stage=$(mktemp -d "$base/otk-state-lint.XXXXXXXX")
  trap 'rm -r -- "$stage"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir "$stage/src" "$stage/scratch"
  git ls-tree -r -z --name-only "$tree" > "$stage/expected"
  # Archive honours repo attributes, including info/attributes and directory
  # exclusions. Reject any substitution, then compare the actual inventory.
  state_check_attrs "$tree" || state_die 'Cannot read staged archive attributes.'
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
  state_podman run --rm --pull=never --network="$network" --http-proxy=false \
    --read-only --cap-drop=ALL --security-opt=no-new-privileges --user=0:0 \
    --env HOME=/nonexistent --env DENO_DIR=/deno-cache --env TMPDIR=/scratch \
    --volume "$stage/src:/src:ro,Z" --volume "$stage/scratch:/scratch:rw,Z" \
    --volume "$state_cache:/deno-cache:$cache_mode,nocopy" --workdir=/src --entrypoint=deno \
    "$state_image" "$@"
}

state_file_url() {
  local path=$1 url=file:///src/ char hex i LC_ALL=C
  for ((i=0; i<${#path}; i++)); do
    char=${path:i:1}
    case "$char" in
      [a-zA-Z0-9/._~-]) url+=$char ;;
      *) printf -v hex '%%%02X' "'$char"; url+=$hex ;;
    esac
  done
  printf '%s\n' "$url"
}

state_check_files() {
  local check=$1 path
  local -a batch=() args=(--permit-no-files)
  if [[ $check == fmt ]]; then args+=(--check); fi
  while IFS= read -r -d '' path; do
    case "${path,,}" in
      *.ts|*.tsx|*.mts|*.cts|*.js|*.jsx|*.mjs|*.cjs) ;;
      *.json|*.jsonc|*.md|*.markdown|*.css|*.scss|*.sass|*.less|*.html|*.htm|*.yaml|*.yml|*.ipynb)
        [[ $check == fmt ]] || continue ;;
      *) continue ;;
    esac
    # File URLs bypass Deno's glob expansion, including literal * and [ names.
    # Encoding preserves URL delimiters/control bytes; arrays and bounded batches
    # preserve NUL-delimited names without exceeding ARG_MAX.
    batch+=("$(state_file_url "$path")")
    if ((${#batch[@]} == 100)); then
      state_run none "$check" "${args[@]}" "${batch[@]}" || return
      batch=()
    fi
  done < "$stage/changed"
  # Deno applies the staged workspace's fmt/lint excludes. An excluded-only
  # batch is allowed, but an empty batch must never select the whole repository.
  if ((${#batch[@]})); then
    state_run none "$check" "${args[@]}" "${batch[@]}" || return
  fi
}

state_check_staged() {
  git diff --cached --name-only --diff-filter=ACMR -z > "$stage/changed" || return
  state_check_files fmt && state_check_files lint
}
