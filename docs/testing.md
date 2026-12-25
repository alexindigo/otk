# Developer testing

All builds, tests, browsers and experiments execute inside `otk-tests-a`
(1.18.34), `otk-tests-b` (1.18.35) and `otk-tests-c` (1.19.3) on `ark.home`, in
`/home/tester/otk`, with `TMPDIR=/home/tester/otk/tmp`. If unavailable, stop;
never fall back to a physical host. `otk-vm` documents the strict pinned route.
Node/Playwright are test tools only; shipped installs need neither.

| # | Developer intent     | Ark transport                                                                                                        | Guest work                                                                   |
| - | -------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1 | Normal commit check  | `python3 scripts/test-matrix.py --lane commit --base HEAD`                                                           | A normally; shared changes fan out to A/B/C; dirty source and smoke included |
| 2 | One browser area     | `python3 scripts/test-vm.py otk-tests-a run -- deno task test:e2e --project=oc-1.18.34 --grep @composer --retries=0` | Fresh context/project; trusted native outcomes                               |
| 3 | Provider integration | `python3 scripts/test-vm.py otk-tests-b run -- deno task test:integration`                                           | Deno file-parallel; matched 1.18.35                                          |
| 4 | Theme/style change   | `python3 scripts/test-vm.py otk-tests-a run -- deno task test:themes --project=themes`                               | One state sweep                                                              |
| 5 | Heavy data/heap      | `python3 scripts/test-vm.py otk-tests-c run -- deno task test:scale --project=scale-1.19.3`                          | Explicit isolated scale                                                      |
| 6 | Milestone/release    | `python3 scripts/test-matrix.py --lane full --guests otk-tests-a,otk-tests-b,otk-tests-c`                            | Complete tiers/versions, scale and compiled upgrades; themes once            |
| 7 | Trace investigation  | `python3 scripts/test-vm.py otk-tests-a run -- npm --prefix tests/browser exec -- playwright show-trace TRACE_PATH`  | Browser stays in guest; use actual retained path                             |

Transport runs on Ark only: receipt, domain UUID/MAC/storage, QGA IP, strict
ED25519 pin, guest DMI/account and disk workspace must agree. Source delivery
includes dirty/untracked files and checksum receipts, excludes secrets and
generated trees, reconciles only prior source-owned removals and preserves guest
extras. Reports live under
`~/TemporaryFiles/otk/plans/test-suite-rearchitecture/evidence/c16/`. Transport
never imports product code or runs a host workload.

## Fast lane

`deno task test:fast` runs every test file that passes with no `prepare:test`,
no native binary and no browser, plus everything under `tests/story/` (see
`tests/story/README.md`). It runs in the test guest like every other tier.
`scripts/tests/fast.ts` lists the root directories; `fast-exclusions.json` lists
files under them that the lane cannot run, each with its reason. A new test file
under a root joins the lane. The lane clears `OTK_TEST_*` and browser settings
from its environment and runs files in parallel. Add `-- --list` to print the
files. The other tiers are unchanged.

Measured on one 4-vCPU Debian guest on 2026-12-23 (measurements, not gates):

| # | Run                                   | Wall          | Tests                               |
| - | ------------------------------------- | ------------- | ----------------------------------- |
| 1 | Before: `test:unit`, then `test:arch` | 730 s + 211 s | 6063 + 749, after `prepare:test`    |
| 2 | `test:fast`, three consecutive runs   | 231-256 s     | 1253 files, 6589, no `prepare:test` |

## Selection and lanes

`test:commit --changed-paths FILE` takes repository-relative NUL-delimited
paths, not line-delimited text. Ark collects explicit base-to-working-tree paths
with rename compression disabled (old and new names), deletions and untracked
source. The guest evaluates `tests/browser/areas.json`; `--areas composer,menus`
unions with automatic areas and smoke. A missing base selects every area, all
integration and themes. A path that matches no row, or a shared-infrastructure
(`broad`) row, adds a bounded fallback: every `@contracts` test and all standard
integration files, beside any mapped areas. A changed integration test selects
itself and the areas that list it. Themes run only for style paths (CSS, tokens,
theme or font paths) in a row that allows them. Docs alone select
static/unit/arch and smoke. Scale changes opt into scale; ordinary changes
exclude it. Native, SQL, protocol and transport changes also request full
milestone qualification. Every collected test needs an area; unknown areas and
accidental empty selections fail visibly. Receipts name the source tree, base,
selection reasons and outcomes.

Guest tiers run sequentially: static/unit/arch, prepare, selected integration,
behavior/contracts, relevant themes/scale. `test:full --version VERSION` runs
complete unit/arch/reuse, integration, behavior, scale, compiled/upgrade and the
visible quarantine lane; themes run only on A. Full matrix transport starts all
three guests in parallel and awaits every receipt; one failure fails
aggregation. Targets of 15 minutes selected and 45 minutes full are
measurements, not gates.

For a repaired version lane, `--lane full --guests otk-tests-a` executes that
guest's complete lane. The receipt records the selected `guests` and sets
`matrixComplete` only when all three version lanes were collected; a subset
receipt does not replace the other guests' qualification evidence.

`--shard=1/2` and `--shard=2/2` pass through to Playwright with separate run,
project, shard and attempt output roots and blob reports. Run extra shards
sequentially on their version guest.
`npm --prefix tests/browser run
acceptance:sharding` verifies the disjoint union
against unsharded collection and executes both real smoke shards. Browser report
rendering/merging belongs in A, never on Ark.

## Per-commit check and PR checks

Each commit gets the selected check: base tiers once, then prepare, the selected
integration files and the selected browser tests on 2.2.6 and 1.19.3, compared
with a failing-ID baseline so only new failures block. `test:commit` takes
`--workers=N` for the browser tier, `--tiers a,b` to keep only the named tiers
and `--keep-going` to run every tier and fail at the end. PRs to `master` run
the full house: every `test:full` tier on both versions, through
`.github/workflows/pr-checks.yml`.

The `ride` merge gate runs changed and directly covered specs, not whole area
cohorts. Declare cross-layer browser dependencies in `browserOwners` in
`tests/browser/areas.json`: each row connects production owner paths to exact
consumer specs in one registered area. The per-commit selector adds that area;
the merge gate adds only the listed specs. Changing those edges checks the
affected specs, not the whole area. The architecture suite checks live paths and
requires composer coverage for the catalog readers, connection and roster.

The architecture suite also checks statically named RPCs in test calls, request
frames, and wire intercepts against server registrations. It catches removed
names even when a fixture uses an untyped frame. A method still registered for
other callers is not a registry error: owner-to-spec edges select the browser
witnesses that verify which intent the UI actually sends.

### Adapter boundary guard

`deno task test:arch` rejects new adapter-package imports and adapter names in
shared TypeScript and JavaScript, including scripts and tests. Comments are not
scanned. `packages/harness-*/` are adapter packages; `packages/harness/` is
shared. The guard excludes its own files because they intentionally name
adapters: `tests/arch/adapter-boundary.ts`,
`tests/arch/adapter-boundary_test.ts`,
`tests/arch/adapter-boundary-baseline.ts`, and
`scripts/tests/adapter-boundary-baseline.ts`.

Inside adapter packages, only `adapter-import` is checked: imports from other
shared workspace packages count against the shrinking baseline, including
relative imports. `@otk/contract` and the future family library are allowed.
Files in the guard's `legacyModuleFiles` list are exempt from the `name` rule
only. Every listed file must exist; additions need the top session's approval.

After removing a leak, run
`deno run --allow-read scripts/tests/adapter-boundary-baseline.ts` in the test
guest and use its output to lower the checked-in baseline in the same commit.
Review the diff: counts may not be raised without the top session's approval.

### Contract snapshot

`deno task test:arch` compares the contract declarations with the checked-in
snapshot. New exports, new optional members, and required additions on
OTK-implemented interfaces are additive. Record additions by running
`deno run --allow-read scripts/tests/contract-snapshot.ts` in the test guest and
replacing `tests/arch/contract-snapshot-baseline.ts` with its output in the same
commit. Review the diff.

Breaking changes and invalid implementation tags fail. Until contract version 1,
a breaking change needs recorded approval: put the exact symbol and, when
applicable, member in `approvedBreaks` with the approval reason. Do not
regenerate the snapshot to hide an unapproved break.

### Canonical visual check

The pre-commit hook compares the staged UI with the baseline PNGs in `HEAD`. It
uses Dark at 1280x800 (and keeps the original 600x800 coverage), one managed
Chromium worker, the real web app and a deterministic external harness. The
`ride` gate repeats the comparison for each selected commit against its first
parent and compares the exact merge result against its baseline PNGs. These
checks do not replace the native behavior witnesses or three-theme sweep.

Run `scripts/install-hooks.sh --visual-image` to prepare the warm rootless
Podman image. Re-run it when a pinned toolchain or lock changes. To check only
the visual step against the current index, run
`.githooks/pre-commit --visual-only`. The hook also follows the capture's local
imports in the staged tree. It skips the browser only when neither those imports
nor the existing visual, UI, client or theme paths changed. Commit a
`coverage/<id>.json` declaration with the issue and expected paint of each new
frame alongside its scene and first PNG. First captures have no prior pixels to
diff; all previous PNGs must stay byte-for-byte unchanged. This does not replace
a product commit's declaration.

For an intentional UI change, add one new
`tests/browser/visual/intents/<id>.json` before capture. Example:

```json
{
  "issue": "2.214",
  "frames": {
    "composer-idle@1280": {
      "composer-toolbar": {
        "expect": "Attach stays at the right of the control row."
      }
    }
  }
}
```

For a new or wider region in an existing frame, add `rects` with the complete
array of `[x, y, width, height]` rectangles and copy that array into the same
region in `scenes.json`. Widenings keep the parent's pixels. Historical intents
are not permissions. An unused declaration warns; a single undeclared pixel, an
undeclared PNG rewrite or a candidate PNG not matching its capture fails the
check. The frame remainder is always checked and cannot itself be declared.

Each `scene@width` is its own Playwright test with the same 65 s timeout. The
project runs with one worker at a time and no retries. Workers reuse Chromium,
but each frame gets a fresh browser context, controller, harness and database.
The ordinary full-frame comparison therefore catches a missing fixture seed even
when no worker restarts. See the [scene fixture inventory](visual-fixtures.md)
for the shared starting facts and the state each scene prepares. `outcomes.json`
records per-test timings, and `visual.json` accounts for the full frame
inventory in one receipt. A missing, duplicate or failed frame blocks the run.

In the assigned DigitalOcean guest, sync the draft with unchanged `ride` goldens
and run
`OTK_VISUAL_DRAFT_INTENT=tests/browser/visual/intents/<id>.json
deno task test:visual --export-only`
in the disk-backed guest tree. This writes proposed frames and diagnostics only
under `.test-state/runs/`; it does not qualify a merge. A spill failure names
the frame, region, diff path and changed-pixel bounds, and identifies nearby
capture elements when available. Fix the UI or correct the declaration, then
rerun. Copy the regenerated replacement files to `baselines/dark-<width>/` and
each corresponding full diff to `diffs/<id>/<scene>@<width>.png`, beside the
declarations and baselines under `tests/browser/visual/`. Include all three in
that same product commit. The declared issue and expected paint are included in
`visual.json` beside the actual diff paths. The exact pixels of the committed
diff must match the generated diff. The exact check-only merge repeats the pixel
comparison and exports `visual.json` and changed-frame evidence. Neither mode
rewrites baselines. Declared geometry and capture-code changes can travel with
the feature. No review hash or approval is needed; `ride-merge.py review` is an
optional evidence preview only.

### Install the state ownership hook

On Ark or a Linux laptop, from a checkout that contains the hook, run
`scripts/install-hooks.sh` once with Git 2.43+ and rootless Podman (no `sudo`).
Setup pulls the digest-pinned Deno 2.9.6 image if missing, seeds its isolated
lockfile-pinned cache, verifies the offline command, then sets `core.hooksPath`
in this repository only. It refuses to replace a different existing hook path or
executable default hooks; integrate them deliberately if you use those. Git's
repository-local setting is shared across linked worktrees. Each worktree uses
its own `.githooks` and staged tree. Repeat setup on a different machine or when
the image/lockfile has new dependencies. An older branch without the tracked
hook still requires G0.

On commit, the hook scans all production browser sources from a private archive
of the index, not the working copy. It rejects archive omissions and
substitutions. Podman mounts the archived source read-only and runs offline,
without the host home directory, credentials or on-demand image pulls. Keep
`TMPDIR` on disk (otherwise the hook uses the user's cache directory). Only this
pre-commit workload may run locally; other tests remain in the project guest. G0
runs the same scanner with or without a local hook.

During rollout, S1-S7 findings are informational. S8 (operation error sinks), S9
(hand-rolled disclosures), S11 (editable placeholders) and S12 (split collection
summaries) block in report mode as well as fail mode. Parse, read and setup
errors also stop the commit. In the test guest, `deno task lint:state` prints
diagnostics; append `--json` for the same findings grouped by rule and area.

## First attempts and quarantine

The four smoke IDs are native metadata tags, retained in each outcome row:
`smoke.native-prompt`, `smoke.attention`, `smoke.navigation` and
`smoke.preferences`. They cover real incremental provider output/reload,
collapsed-panel background permission/file completion, history/drafts with a
rejected dirty-editor release, and cross-context preference persistence.
Collection rejects a missing or duplicate smoke owner.

Only full-matrix transport enables one automatic retry. Ordinary/focused checks
have zero retries; `failOnFlakyTests` is always true. First-pass, flaky, failed,
quarantined and not-run are separate report categories. Flaky and not-run fail
qualification. Failed first-attempt trace, screenshot, video, browser evidence
and fixture logs remain in their unique run roots, including after a passing
retry.

`quarantine.json` starts as `[]`. Reviewed entries require stable test title
`id`, exact `project`, `reason`, diagnosed `failureClass`, `issue`, named
`owner` and future ISO UTC `expiry`. Collection rejects unknown, duplicate,
incomplete and expired entries. Full qualification runs active entries in a
visible zero-retry lane. Failure/flakiness/not-run still fails the aggregate. A
passing active entry is labeled `passed; active quarantine metadata`. Tooling
never adds quarantine. `acceptance:reporting` owns the deliberately flaky child
outside ordinary discovery and proves its nonzero exit and retained
first-attempt artifacts.

Fixture/provider revisions invalidate matching snapshots. UI-only changes reuse
native datasets and rebuild exact-tree assets. New tests belong in the Node
browser island or the explicit Deno tier; the migration ledger audits ownership.

## PR checks

`Full-house PR checks` runs on PRs to `master`, pushes to `master`, and manual
dispatch. It uses GitHub-hosted Ubuntu 24.04 guests, not self-hosted machines or
cloud credentials. Fork PRs use the same read-only token and need no secrets.
The workflow never uses `pull_request_target` or persists checkout credentials.

| # | Job per native version                                                                                  | Slices   | Timeout      |
| - | ------------------------------------------------------------------------------------------------------- | -------- | ------------ |
| 1 | Base: prepare, fmt, lint, check, unit, arch, no-product-hooks, reuse, collection, quarantine, migration | 1        | 60 min       |
| 2 | Prepare and integration                                                                                 | 1        | 60 min       |
| 3 | Prepare and integration-scale                                                                           | 1        | 60 min       |
| 4 | Prepare, collection and browser                                                                         | 4 shards | 60 min each  |
| 5 | Prepare and browser-scale, when admitted by the migration ledger                                        | 2 shards | 120 min each |
| 6 | Prepare and themes (2.2.6 only)                                                                         | 1        | 60 min       |

There are 19 test jobs across opencode 1.19.3 and 2.2.6, followed by
`full-house`. Each runs `deno task test:full` with explicit tiers/shards. The
branch's `scripts/ci/provision.sh VERSION` installs the pinned Node, Deno,
native binary, provider cache and Chromium, verifies native/denort hashes, and
activates the user systemd bus. Deno, npm, browser, native and provider caches
are keyed by their versions or source hashes. Temporary fixtures stay in
`$RUNNER_TEMP/otk-tmp`, outside the Git checkout. The 2.2.6 integration job also
provisions 1.19.3 for the native migration test.

`full-house` proves every expected job, tier and browser shard ran exactly as
planned, and every receipt names the same source tree. A missing receipt or
shard fails the check, as do test failures, flaky results and not-run tests.
Every tier still runs after a failed tier. Full-matrix runs allow one retry; a
passing retry does not turn a flaky result into a passing qualification.

Read the `full-house` job summary for failing IDs and coverage errors. On PRs,
it compares failures with the latest completed master push record and labels
them "new in this PR" or "also failing on master". Both labels still fail the
check. Until a master record exists, the summary says no baseline is available.
The master record is `failing-ids-master`; each job's receipts, JUnit and logs
are `receipts-JOB`. Failed jobs also retain traces, screenshots and video in
`diagnostics-JOB`. Artifacts expire after 14 days.

The workflow does not configure branch protection or required checks. Its first
GitHub run happens only when the CI branch is published with user approval;
local rehearsal is not a claim that GitHub Actions has run successfully.
