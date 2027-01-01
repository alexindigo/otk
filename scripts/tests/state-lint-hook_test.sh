#!/usr/bin/env bash
# SPDX-License-Identifier: LGPL-3.0-only
# Run in the project test guest with disk-backed TMPDIR and rootless Podman.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
source "$root/scripts/tests/state-lint-container.sh"
test "$(state_file_url 'packages/ui/a [b]*%#?.tsx')" = 'file:///src/packages/ui/a%20%5Bb%5D%2A%25%23%3F.tsx'
test "$(state_file_url $'line\n\t\r\\\xc3\xa9.ts')" = 'file:///src/line%0A%09%0D%5C%C3%A9.ts'
scratch=$(mktemp -d "${TMPDIR:?Set guest disk-backed TMPDIR}/state-lint-hook-test.XXXXXXXX")
trap 'rm -r -- "$scratch"' EXIT
git -C "$root" archive --format=tar "$(git -C "$root" write-tree)" | tar xf - -C "$scratch"
cd "$scratch"
git init -q
git add --all
git config --local core.hooksPath .other-hooks
if scripts/install-hooks.sh > setup.log 2>&1; then
  echo 'Installer replaced an existing hooks path' >&2; exit 1
fi
grep -q 'Existing core.hooksPath' setup.log
test "$(git config --local core.hooksPath)" = .other-hooks
git config --local --unset core.hooksPath
scripts/install-hooks.sh > setup.log 2>&1 || { cat setup.log; exit 1; }
test "$(git config --local core.hooksPath)" = .githooks

# The install above checks an unborn branch. Give later checks a private fixture
# HEAD so their file lists exercise ordinary staged changes, not the whole tree.
baseline=$(git -c user.name='Hook Test' -c user.email=hook@example.test \
  commit-tree "$(git write-tree)" -m 'Hook fixture baseline')
git update-ref HEAD "$baseline"

stage_files() {
  deno fmt --quiet "$@"
  git --literal-pathspecs add -- "$@"
}

# Focus the mode test on its two fixtures. Fail mode must not be held red by
# existing rollout candidates. Do not edit the production worktree or cache.
git rm -qr -f -- packages/ui web/src
# Deno resolves workspace metadata at startup even if it lints only two paths.
git -C "$root" show ":packages/ui/deno.json" > ui-deno.json
mkdir -p packages/ui web/src
mv ui-deno.json packages/ui/deno.json
git add packages/ui/deno.json
timer=web/src/new-timer.ts
barrel=web/src/owner-wiring.ts
view=web/src/new-view.tsx
printf 'import { cell } from "./owner-wiring.ts";\nexport function View(input: { draft: string }) { const [draft] = cell(input.draft); return <input value={draft()} />; }\n' > "$view"
stage_files "$view"

good() {
  printf 'export const marker = true;\n' > "$timer"
  printf 'export const cell = (v: string) => [() => v];\n' > "$barrel"
}
bad() {
  printf 'const key = "setTimeout"; const { [key]: later } = self; later?.(() => {});\n' > "$timer"
  printf 'export { createSignal as cell } from "solid-js";\n' > "$barrel"
}
hook() {
  local expected=$1 status=0 started=$SECONDS
  git hook run pre-commit > result.log 2>&1 || status=$?
  printf 'hook expected=%s exit=%s elapsed=%ss\n' "$expected" "$status" "$((SECONDS-started))"
  if [[ $status != "$expected" ]]; then cat result.log >&2; exit 1; fi
}

for mode in report fail; do
  sed -i -E "s/(export const mode: Mode = \"?)(report|fail)/\1$mode/" tests/arch/state-lint.ts
  git add tests/arch/state-lint.ts
  bad; stage_files "$timer" "$barrel"; good
  if [[ $mode == report ]]; then hook 0; else hook 1; fi
  grep -Eq "^$timer:[0-9]+:[0-9]+: \[S6\]" result.log
  grep -Eq "^$view:[0-9]+:[0-9]+: \[S1\]" result.log
  cp result.log previous.log
  if [[ $mode == report ]]; then hook 0; else hook 1; fi
  cmp previous.log result.log
  good; stage_files "$timer" "$barrel"; bad
  hook 0
  grep -Fq "state-lint ($mode): 0 findings" result.log
done

operation_view=web/src/new-operation.tsx
printf 'export const neutral = true;\n' > "$operation_view"
git add "$operation_view"
printf 'import { operationFailure as fail } from "@otk/client"; export const output = <div>{fail(new Error())}</div>;\n' > "$operation_view"
hook 0
stage_files "$operation_view"
printf 'export const neutral = true;\n' > "$operation_view"
hook 1
grep -Eq "^$operation_view:[0-9]+:[0-9]+: \[S8\]" result.log
git add "$operation_view"

# S9 blocks staged disclosures even though the rest of D85 stays in report.
sed -i -E 's/(export const mode: Mode = "?)fail/\1report/' tests/arch/state-lint.ts
git add tests/arch/state-lint.ts
fold=web/src/new-disclosure.tsx
fold_good() { printf 'export const view = <span>Details</span>;\n'; }
fold_bad() { printf 'const key = "aria-expanded"; const attrs = {[key]: false}; export const view = <button {...attrs}>Details</button>;\n'; }
fold_bad > "$fold"; stage_files "$fold"; fold_good > "$fold"
hook 1
test "$(grep -c '\[S9\]' result.log)" = 1
grep -Eq "^$fold:[0-9]+:[0-9]+: \[S9\].*aria-expanded" result.log
grep -Fq 'state-lint (report): 1 findings' result.log
cp result.log previous.log
hook 1
cmp previous.log result.log
fold_good > "$fold"; stage_files "$fold"; fold_bad > "$fold"
hook 0
grep -Fq 'state-lint (report): 0 findings' result.log

outside=web/rename-disclosure.tsx
renamed=web/src/rename-disclosure.tsx
fold_bad > "$outside"; stage_files "$outside"
hook 0
git mv "$outside" "$renamed"; fold_good > "$renamed"
hook 1
test "$(grep -c '\[S9\]' result.log)" = 1
grep -Eq "^$renamed:[0-9]+:[0-9]+: \[S9\]" result.log
stage_files "$renamed"
hook 0

# S13 uses staged source, including aliases carried by a second file.
meaning=web/src/meaning.tsx
rail=web/src/rail.ts
printf 'export { default as Rail } from "../../packages/ui/components/DotRail.tsx";\n' > "$rail"
git add "$rail"
meaning_good() {
  printf 'import { Rail } from "./rail.ts"; import type { ServerCheck } from "@otk/client";\nexport const View = (props: {fact: ServerCheck}) => <Rail variant="check" check={props.fact} />;\n';
}
meaning_bad() {
  printf 'import * as art from "./rail.ts";\nexport const View = () => <art.Rail variant="check" state="idle" />;\n';
}
meaning_bad > "$meaning"; stage_files "$meaning"; meaning_good > "$meaning"
hook 1
grep -Eq "^$meaning:[0-9]+:[0-9]+: \[S13\].*DotRail" result.log
meaning_good > "$meaning"; stage_files "$meaning"; meaning_bad > "$meaning"
hook 0
grep -Fq 'state-lint (report): 0 findings' result.log

printf 'const broken = ;\n' > "$timer"
git add "$timer"
hook 1
grep -q 'SyntaxError' result.log
! grep -q 'findings in' result.log
good; stage_files "$timer" "$barrel"

printf 'web/src/new-timer.ts export-ignore\n' > .gitattributes
git add .gitattributes
hook 1
grep -q 'Archive omitted staged paths' result.log
printf 'web/src/new-timer.ts export-subst\n' > .gitattributes
git add .gitattributes
hook 1
grep -q 'export-subst can change staged bytes' result.log
git rm -f .gitattributes

# Plan verification #7/#8: formatting and lint use the index, with no browser.
check=web/src/staged-check.tsx
printf 'export const View=()=> <span>Clean UI</span>;\n' > "$check"
git add "$check"
hook 1
grep -q 'not formatted' result.log
printf 'const unused = true;\nexport const View = () => <span>Clean UI</span>;\n' > "$check"
stage_files "$check"
hook 1
grep -q 'no-unused-vars' result.log
printf 'export const View = () => <span>Clean UI</span>;\n' > "$check"
stage_files "$check"
hook 0
! grep -iEq 'visual-hook|chromium|playwright|screenshot' result.log
test ! -e scripts/tests/visual-hook.sh
printf 'const unused= true;export const View=()=> <span>Dirty UI</span>;\n' > "$check"
hook 0

# Reset only this private fixture index to test empty and non-Deno selections.
# Leave an unrelated unformatted, lint-failing file in HEAD: an empty filtered
# selection must not accidentally fall back to checking the whole repository.
git add "$check"
baseline=$(git -c user.name='Hook Test' -c user.email=hook@example.test \
  commit-tree "$(git write-tree)" -p HEAD -m 'Unrelated dirty fixture')
git update-ref HEAD "$baseline"
printf '#!/bin/sh\nexit 0\n' > non-deno.sh
git add non-deno.sh
hook 0
! grep -q 'Checked' result.log

# Excluded-only arguments must be skipped by Deno's staged configuration.
mkdir -p config
printf 'const unused= true;\n' > config/excluded.ts
printf 'not { formatted\n' > config/excluded.json
git add -f config/excluded.ts config/excluded.json
hook 0

# Spaces, option-like names, glob characters, newlines and multiple batches.
names=()
unusual_names=('space name.ts' '-option.ts' '[literal]*.ts' $'line\nbreak.ts'
  'percent%#question?.ts' 'back\slash.ts' $'tab\tcarriage\r.ts' $'unicode-\xc3\xa9.ts')
for name in "${unusual_names[@]}"; do
  printf 'export const marker = true;\n' > "$name"
  names+=("$name")
done
for ((i=0; i<205; i++)); do
  name="batch-$i.ts"
  printf 'export const marker = true;\n' > "$name"
  names+=("$name")
done
git --literal-pathspecs add -- "${names[@]}"
hook 0
for name in "${unusual_names[@]}"; do
  printf 'const unused = true;\n' > "$name"
  git add -- ":(literal)$name"
  hook 1
  grep -q 'no-unused-vars' result.log
  printf 'export const marker = true;\n' > "$name"
  git add -- ":(literal)$name"
done
printf 'const unused = true;\n' > batch-204.ts
git add batch-204.ts
hook 1
grep -q 'no-unused-vars' result.log
printf 'export const marker = true;\n' > batch-204.ts
git add batch-204.ts
git rm -f -- batch-204.ts
hook 0

# Workspace API lint, including no-slow-types, stays active without networking.
api=packages/protocol/mod.ts
printf '\nexport function hookSlowType(value: string) {\n  return value;\n}\n' >> "$api"
stage_files "$api"
hook 1
grep -q 'no-slow-types' result.log
git show "HEAD:$api" > "$api"
git add "$api"
hook 0

# A fresh empty parser volume is a genuine offline bootstrap failure, not a
# stubbed runner. Alter only this private checkout's mount selection.
empty_cache=$(podman --remote=false volume create)
trap 'podman --remote=false volume rm "$empty_cache" >/dev/null; rm -r -- "$scratch"' EXIT
sed -i "s/^state_cache=.*/state_cache=$empty_cache/" scripts/tests/state-lint-container.sh
hook 1
grep -iEq 'cached|cache' result.log
! grep -q 'findings in' result.log
printf 'Staged hook: state lint, archive, offline cache, fmt, lint, clean UI, index isolation, excludes, non-Deno and filename/batch checks passed.\n'
