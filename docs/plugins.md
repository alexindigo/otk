# Plugin Foundation v1

OTK plugins are server-side JavaScript modules with host-rendered, declarative
composer controls. This describes the shipped `manifestVersion: 1` API, not
OpenCode's native plugin API. Plugins cannot add arbitrary browser code, panels,
file renderers, tools or skills through this API.

## Locations and approval

Each plugin directory contains `manifest.json`, its server module, and any local
JavaScript dependencies:

```text
plugins/
  session-babysitter/
    manifest.json
    service.js
    logic.js
```

Built-ins live in the repository's `plugins/<id>/` directory and are embedded by
`scripts/compile.sh`. They are enabled by default. User plugins live in
`<state-dir>/plugins/<id>/`, where `<state-dir>` is OTK's per-port state
directory, and are disabled until explicitly enabled in Settings > Plugins.
Restart OTK after installing a new directory so it is discovered.

Enabling a user plugin approves a SHA-256 digest of the entire tree, including
non-imported files. Symlinks and non-regular files are rejected. The host stages
the captured, approved bytes under `<state-dir>/plugin-staging/<id>/<digest>/`;
the worker loads that digest-addressed snapshot, not mutable installation files.
The host verifies live source against approval on every worker restart. Changed
files need fresh approval; they are never automatically approved.

An enabled, valid and approved user plugin with the same ID pauses the built-in.
Consent, controls and private session data remain separate by `(source, id)`,
where `source` is `"builtin"` or `"user"`. Disabling the override allows the
built-in to resume; it does not transfer private data.

## Manifest

This complete manifest declares one of the currently supported composer toggles:

```json
{
  "manifestVersion": 1,
  "id": "example",
  "name": "Example",
  "version": "1.0.0",
  "description": "Records changes to a session toggle.",
  "license": "MIT",
  "runtime": { "server": "service.js" },
  "hooks": ["control.changed"],
  "capabilities": { "network": false, "sendPrompt": false },
  "ui": {
    "composerControls": [
      {
        "id": "watch",
        "kind": "toggle",
        "slot": "composer.settings",
        "after": "owner",
        "icon": "baby",
        "label": "Watch session",
        "rootOnly": true,
        "requiresSettlement": false
      }
    ]
  }
}
```

Validation is strict, including nested objects: unknown fields are rejected.

| # | Field                    | Contract                                                                                                                                                                                  |
| - | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | `manifestVersion`        | Exactly `1`.                                                                                                                                                                              |
| 2 | `id`                     | Matches its directory name and `^[a-z0-9][a-z0-9-]{0,63}$`. Control IDs use the same pattern.                                                                                             |
| 3 | `name`, `version`        | Required nonempty printable ASCII, at most 100 and 64 characters. Version is text, not semver-validated.                                                                                  |
| 4 | `description`, `license` | Optional nonempty printable ASCII, at most 512 and 100 characters.                                                                                                                        |
| 5 | `runtime.server`         | Required contained relative `.js` or `.mjs` path, at most 240 printable ASCII characters. No empty, `.` or `..` path segments, backslashes, `:`, `%`, `?` or `#`. The file must exist.    |
| 6 | `hooks`                  | Required array of distinct names from the event table below; an empty array is allowed.                                                                                                   |
| 7 | `capabilities`           | Required object: `network` must be `false`; `sendPrompt` is boolean, default `false`.                                                                                                     |
| 8 | `ui.composerControls`    | Optional array, default empty, maximum four controls with distinct IDs. `ui` itself is optional.                                                                                          |
| 9 | Control declaration      | Required `id`, `label` (1-80 printable ASCII characters), and the exact `kind`, `slot`, `after`, `icon`, `rootOnly` values shown above. `requiresSettlement` is boolean, default `false`. |

Controls appear after the owner indicator in the settings row of saved,
non-archived root sessions, not drafts or children. A control requiring
settlement is hidden when the session's harness lacks settlement support.
Enabling a plugin does not turn its per-session controls on.

## Worker runtime and lifecycle

The server module must export `activate(ctx)`, which may be async. Use local ESM
JavaScript imports. Workers have default-deny permissions: no network,
environment, subprocess, FFI, system, write or external module-import
permissions. Reads are limited to the trusted bootstrap directory and the plugin
installation's read root. State changes use host RPC through `ctx`, not
filesystem writes. Development server invocation needs Deno's
`--unstable-worker-options`; OTK's start and compile tasks already include it.

Activation and dispatched callbacks have a 10-second silence budget. Time spent
awaiting their own host RPC is excluded from that budget. Heartbeats run every
30 seconds with a 10-second reply deadline. Crashes, invalid worker traffic and
silence failures retire the worker and retry with exponential backoff from 5
seconds to 5 minutes. A minute of healthy operation resets the backoff. Invalid
or changed source fails preparation rather than being auto-approved.

Hooks are serialized per plugin/session; different sessions may overlap. Await
host calls before returning from a handler. Recovery starts a new worker and
re-seeds opted-in sessions through `session.reconcile`; in-memory state and
timers do not survive restart.

On deactivation, authority is revoked before cleanup. Managed timers are
cancelled, pending RPC promises reject, and registered disposers run in reverse
order. The host allows up to two seconds for cleanup before termination. Cleanup
cannot make new host effects after authority is revoked.

User plugins additionally require a successful runtime sandbox probe. It checks
real on-disk dynamic imports: an allowed module must load and an outside module
must produce a read-permission denial. This also runs in compiled binaries;
embedded imports alone do not prove enforcement. Inconclusive results or probe
cleanup failure disable user plugins and publish `userPluginsNotice`. Built-ins
remain available. Do not bypass this check.

## The `ctx` API

Types and event shapes are defined in
[`core/plugins/rpc.ts`](../core/plugins/rpc.ts). These are the complete context
members:

| # | Member                                                    | Behavior                                                                                                                                                                                                    |
| - | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | `pluginId`, `source`                                      | Read-only host-assigned identity.                                                                                                                                                                           |
| 2 | `hooks.on(name, handler)`                                 | Register a sync or async handler for a declared hook; returns an unsubscribe function. Undeclared hooks throw.                                                                                              |
| 3 | `controls.setTooltipMeta(controlID, sessionID, meta)`     | `Promise<void>`; `meta` is `{ lastPingAt?: number }` with a finite numeric timestamp, or `null` to clear. Only declared control IDs are accepted. Metadata is an in-memory projection, not durable storage. |
| 4 | `sessionData.get(sessionID)`                              | Resolves to `{ value, revision }` or `null`.                                                                                                                                                                |
| 5 | `sessionData.set(sessionID, value, options?)`             | Replaces the session's entire JSON value. `options` may contain `expectedRevision`. Resolves to `{ ok: true, revision }` or `{ ok: false, code: "conflict" }`.                                              |
| 6 | `actions.commitStopDecision(input)`                       | Atomically commits session state and an optional prompt against a live settled occurrence; see below.                                                                                                       |
| 7 | `diagnostics.warn(message)`                               | `Promise<void>`; host diagnostics redact paths and likely secrets, sanitize text and truncate it to 256 characters. Do not send sensitive data.                                                             |
| 8 | `timers.setTimeout(fn, ms)`, `timers.setInterval(fn, ms)` | Managed sync or async callbacks; each returns a cancellation function. A rejected timer callback reports worker failure.                                                                                    |
| 9 | `register(disposer)`                                      | Registers a sync or async cleanup function; returns nothing. Returning a function from `activate` is not a cleanup registration.                                                                            |

Session data is private to `otk-plugin:<source>:<id>`, with one record per
session. JSON-serialized values are limited to 16 KiB. Revision zero means no
record exists; successful writes increment the revision. Use
`stored?.revision ?? 0` for compare-and-swap, then reread and recompute on
conflict rather than overwriting newer state. Permanent session deletion removes
plugin session data, including for disabled plugins, and prevents late workers
from recreating it.

Invalid or unauthorized RPC arguments reject with a generic host-request error;
they are not necessarily returned as structured decision refusals.

## Supervision events and decisions

All timestamps (`at`, `lastPingAt`, `proposedAt`, `settledAt`) are numeric
milliseconds since the Unix epoch. `terminal` is the host's terminal occurrence
identifier, not a terminal emulator ID. Hooks receive these objects:

| # | Hook                | Payload                                                                                                                                                                                                                                                                                                                              |
| - | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 | `control.changed`   | `{ controlID, sessionID, on, controlRevision, baselineTerminal, at }`                                                                                                                                                                                                                                                                |
| 2 | `session.runEnded`  | `{ sessionID, terminal, runID?, outcome, at }`; `outcome` is `"succeeded"`, `"interrupted"` or `"failed"`.                                                                                                                                                                                                                           |
| 3 | `session.settled`   | Run-ended fields with `outcome: "succeeded"`, plus `{ occurrenceToken, controlOn, controlRevision, baselineTerminal }`. The dispatcher also supplies `controlID`.                                                                                                                                                                    |
| 4 | `prompt.resolved`   | `{ sessionID, terminal, occurrenceKey, state, at }`; `state` is `"delivered"`, `"unknown"`, `"withdrawn"` or `"failed"`.                                                                                                                                                                                                             |
| 5 | `session.reconcile` | `{ sessionID, controlOn, controlRevision, baselineTerminal, recentOccurrences, pendingEffect?, at }`. Recent occurrences contain `{ terminal, outcome, at }` (the runtime may also include `runID`). `pendingEffect` contains `{ terminal, occurrenceKey, state, proposedAt, settledAt? }`, where `state` also permits `"admitted"`. |

Supervision follows opted-in root sessions even when no browser displays them.
Turning a control on establishes a baseline: an already idle session does not
become a new settled occurrence. `session.runEnded` records live execution ends,
not replayed idle snapshots. A successful run must have no native work,
permissions, questions, active descendants or pending descendant inputs, no held
permission slot, and matching live settlement evidence before `session.settled`
is emitted. Missing evidence does not authorize automation. The ordered
run-ended callback precedes settlement. Recovery includes bounded recent history
(up to 16 occurrences), not a complete event log.

To act on `session.settled`, call:

```ts
const result = await ctx.actions.commitStopDecision({
  sessionID: event.sessionID,
  occurrenceToken: event.occurrenceToken,
  statePatch: nextValue,
  expectedRevision: stored?.revision ?? 0,
  prompt: { text: "Optional follow-up prompt" },
});
```

`statePatch` replaces the whole value; it is not a merge patch. Omit `prompt`
for a state-only decision. A prompt requires `capabilities.sendPrompt: true`.
Tokens are opaque, tied to the active worker, session, terminal, policy and
control revisions, and rechecked after asynchronous reads. New work, user input,
Stop, control/policy changes, ownership changes, archive/deletion or retirement
can invalidate a decision.

State compare-and-swap, durable effect identity and prompt ledger admission
share one transaction. Refused admission rolls back state. Duplicate prompt
decisions for the same control/terminal reuse the existing message identity; if
`expectedRevision` is stale on a duplicate decision, the host returns
`{ ok: true, revision, messageID }` with the current revision and existing
message identity without writing `statePatch` or returning `conflict`. An
expired or failed effect is not re-sent. Accepted admission is not proof of
native delivery: observe `prompt.resolved` or reconciliation. Automation is
attributed to the plugin, uses the session's native selection, and expires when
no longer deliverable; turning Off or Stop withdraws undelivered automation, not
human drafts or already delivered prompts.

Success is `{ ok: true, revision, messageID? }`. Refusal is
`{ ok: false, code, message }`:

| # | Code                | Meaning                                                                               |
| - | ------------------- | ------------------------------------------------------------------------------------- |
| 1 | `stale`             | Occurrence/worker authority expired, or selection changed during a read.              |
| 2 | `conflict`          | Session-data revision changed; reread and recompute.                                  |
| 3 | `unauthorized`      | Plugin inactive or prompt capability unavailable.                                     |
| 4 | `selection-unknown` | The delivery path requires a known native agent/model selection.                      |
| 5 | `rejected`          | No longer deliverable, invalid prompt admission, or a previous effect expired/failed. |

## Client/server protocol

[`packages/protocol/plugins.ts`](../packages/protocol/plugins.ts) defines the
OTK-owned `plugins` capability, RPC methods, receipts and server frames. These
are for OTK clients, not additional methods on worker `ctx`:

| # | Surface                  | Parameters / contents                                                                                                                                                                                       |
| - | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | `plugins.list`           | `{}` -> `{ revision, userPluginsAllowed, userPluginsNotice?, plugins }`.                                                                                                                                    |
| 2 | `plugins.setEnabled`     | `{ source, pluginId, enabled }` -> same fields plus `revision`. Enabling a user plugin approves its current files.                                                                                          |
| 3 | `plugins.control.set`    | `{ source, pluginId, controlId, sessionID, on, expectedRevision? }` -> same identity/choice plus `revision`, without `expectedRevision`. Conflicts are RPC errors.                                          |
| 4 | `plugins.snapshot` frame | Catalog snapshot plus `t: "plugins.snapshot"`. Summaries contain identity, display metadata, enabled/policy revision, override/approval flags, capabilities, declarations, status and optional `lastError`. |
| 5 | `plugins.controls` frame | `{ t: "plugins.controls", sessionID: string \| null, catalogRevision, controls }`; each state contains identity, `revision`, `on`, `visible`, `status`, optional `lastPingAt`.                              |

Wire identities use `pluginId` and `controlId`; worker hook payloads use
`controlID`. Status is `"starting"`, `"ready"`, `"degraded"`, `"failed"` or
`"stopped"`. A saved On choice remains On during failure; runtime status tells
the client whether automation is available.

## Minimal server module

Save this as `service.js` beside the example manifest above. It records toggle
changes without sending prompts or accessing the filesystem:

```js
export function activate(ctx) {
  async function rememberChoice(event) {
    if (event.controlID !== "watch") return;
    const stored = await ctx.sessionData.get(event.sessionID);
    const result = await ctx.sessionData.set(
      event.sessionID,
      { on: event.on, changedAt: event.at },
      { expectedRevision: stored?.revision ?? 0 },
    );
    if (!result.ok) await ctx.diagnostics.warn("Example state conflict");
  }
  ctx.hooks.on("control.changed", rememberChoice);
}
```

For a complete supervision plugin with CAS retries, reconciliation, tooltip
metadata and atomic stop decisions, see
[`plugins/session-babysitter/`](../plugins/session-babysitter/), especially
`service.js` and its pure transforms in `logic.js`. Runtime enforcement lives in
[`core/plugins/`](../core/plugins/); manifest validation is in `manifest.ts`,
approval/staging in `catalog.ts`, lifecycle in `host.ts`/`worker-entry.ts`, and
decision fencing in `supervision-bridge.ts`/`worker-actions.ts`.
