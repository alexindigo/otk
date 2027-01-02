# OTK Plugin Authoring Guide

OTK plugins are approved installations with an optional JavaScript server
runtime and host-rendered declarative composer controls. This describes OTK's
`manifestVersion: 1` API, not OpenCode's native plugin API. The core provides
render, panel and tool request handlers, browser Right Panel tabs and shared
data, agent tools and skills. File renderers power both the File Preview dialog
and "Open in new tab".

## Locations and approval

Each plugin directory contains `manifest.json`, any declared runtime modules,
and their local JavaScript dependencies:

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

Both built-in and user installations have deterministic SHA-256 tree digests.
Enabling a user plugin approves a digest of the entire tree, including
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

| # | Field                    | Contract                                                                                                                                                                                                                                                     |
| - | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 | `manifestVersion`        | Exactly `1`.                                                                                                                                                                                                                                                 |
| 2 | `id`                     | Matches its directory name and `^[a-z0-9][a-z0-9-]{0,63}$`. Control IDs use the same pattern.                                                                                                                                                                |
| 3 | `name`, `version`        | Required nonempty printable ASCII, at most 100 and 64 characters. Version is text, not semver-validated.                                                                                                                                                     |
| 4 | `description`, `license` | Optional nonempty printable ASCII, at most 512 and 100 characters.                                                                                                                                                                                           |
| 5 | `runtime`                | Optional object with optional `server` and `client`. Each declared entry is a contained relative `.js` or `.mjs` path, at most 240 printable ASCII characters. No empty, `.` or `..` segments, backslashes, `:`, `%`, `?` or `#`. Declared files must exist. |
| 6 | `hooks`                  | Optional array of distinct event names; defaults to `[]`.                                                                                                                                                                                                    |
| 7 | `capabilities`           | Optional, default `{ "network": false, "sendPrompt": false }`. When present, `network` must be `false`; `sendPrompt` is boolean, default `false`.                                                                                                            |
| 8 | `ui.composerControls`    | Optional array, default empty, maximum four controls with distinct IDs. `ui` itself is optional.                                                                                                                                                             |
| 9 | Control declaration      | Required `id`, `label` (1-80 printable ASCII characters), and the exact `kind`, `slot`, `after`, `icon`, `rootOnly` values shown above. `requiresSettlement` is boolean, default `false`.                                                                    |

Controls appear after the owner indicator in the settings row of saved,
non-archived root sessions, not drafts or children. A control requiring
settlement is hidden when the session's harness lacks settlement support.
Enabling a plugin does not turn its per-session controls on.

## Browser Right Panel tabs

Declare `ui.panels` and `runtime.client` to add tabs to the expanded Right Panel
header and collapsed rail. A server runtime is optional; client-only panels work
without a Worker.

```json
{
  "manifestVersion": 1,
  "id": "ticket-board",
  "name": "Ticket Board",
  "version": "1",
  "runtime": { "client": "client.js", "server": "service.js" },
  "ui": {
    "panels": [
      {
        "id": "board",
        "title": "Tickets",
        "description": "Project tickets",
        "icon": "ticket.svg",
        "styles": "panel.css"
      }
    ]
  }
}
```

At most four panels are allowed, with distinct IDs matching
`^[a-z0-9][a-z0-9-]{0,31}$`. Titles are 1-60 printable ASCII characters;
optional descriptions are 1-200. The icon is the built-in Tabler key `baby` or a
contained relative `.svg` file of at most 32 KiB. Optional `styles` names a
contained relative `.css` file. Asset paths use the runtime path restrictions
above. Files must exist when the catalog verifies the installation. Custom SVG
icons are masks painted with the tab's current text color.

The client ESM module exports `mountPanel(root, ctx)`, optionally async. It
mounts directly into the supplied light-DOM root and inherits OTK's live CSS
theme variables. OTK wraps the stylesheet in `@scope` inside that root. Approved
client code runs with ordinary page authority; this is not a sandbox. Relative
ESM imports remain relative to the versioned module URL. Use `ctx.assetUrl()`
for images and other asset references in client code. Relative CSS `url(...)`
references are resolved against the versioned stylesheet URL before inlining.

```js
export function mountPanel(root, ctx) {
  const output = document.createElement("output");
  root.append(output);
  async function refresh() {
    const project = ctx.project();
    if (!project) return;
    output.textContent = JSON.stringify(
      await ctx.call("load", { projectKey: project.projectKey }),
    );
  }
  function failed(cause) {
    if (!ctx.signal.aborted) output.textContent = cause.message;
  }
  ctx.onDataChanged(() => refresh().catch(failed));
  ctx.onProjectChange(() => refresh().catch(failed));
  refresh().catch(failed);
  return () => output.remove();
}
```

| #  | Browser context member          | Contract                                                                                                                                                                           |
| -- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1  | `panelId`, `pluginId`, `source` | Host-assigned identity.                                                                                                                                                            |
| 2  | `session()`                     | Current `{ sidecarId, sessionID, projectID?, taskID?, directory? }`, or `undefined`.                                                                                               |
| 3  | `onSessionChange(fn)`           | Subscribe to selection changes; returns unsubscribe. Read the initial value with `session()`.                                                                                      |
| 4  | `project()`                     | Current `{ sidecarId, projectKey, directory, name? }`, or `undefined`. `projectKey` is the selected project directory on that sidecar.                                             |
| 5  | `onProjectChange(fn)`           | Subscribe to project changes; returns unsubscribe. Read the initial value with `project()`.                                                                                        |
| 6  | `call(method, params?)`         | Invoke the server's `ctx.panel.handle(method, handler)` through `plugins.panel.call`; resolves to the handler's value. Requires an enabled, active server runtime.                 |
| 7  | `onDataChanged(fn)`             | Receive this plugin's scoped invalidations and reconnect notifications. Returns unsubscribe. Reread data through a server handler using `ctx.data.project()` or `ctx.data.global`. |
| 8  | `openFile(path, line?)`         | Resolve file facts in the selected session and open OTK's normal preview. Unavailable targets report through OTK and reject. `line` is a one-based number.                         |
| 9  | `assetUrl(path)`                | Versioned asset URL using this plugin's owning sidecar and digest.                                                                                                                 |
| 10 | `signal`, `onDispose(fn)`       | Mount lifetime cancellation and cleanup registration. Subscriptions are automatically detached.                                                                                    |
| 11 | `task()`                        | Current `{ sidecarId, taskID, name, directory, projectKey }`, or `undefined`. Available on Task Home and inside a task member session, without requiring a selected session.       |
| 12 | `onTaskChange(fn)`              | Subscribe to task changes; returns unsubscribe. Read the initial value with `task()`. A task from another sidecar is never exposed.                                                |

Switching tabs, collapsing the panel, disabling the plugin or unmounting OTK
aborts `signal`, removes scoped styles and runs registered cleanup plus any
cleanup returned by `mountPanel`. Late imports are discarded. Load/mount errors
remain inside the panel with Retry. Unrelated catalog status changes do not
remount an open panel. Plugins should preserve important user input in their own
durable state rather than relying on a mounted DOM node.

The saved view ID is `plugin:<pluginId>:<panelId>`, unchanged by a user override
of a built-in plugin. A saved plugin tab shows Loading panel while the initial
catalog loads, rather than flashing Sessions. Catalog failure shows "Plugins
could not be loaded." with Retry, preserving the saved tab.

Assets use authenticated `GET /api/plugins/<source>/<pluginId>/<digest>/<path>`
and credentialed cross-origin loading for remote sidecars. Only active enabled,
unpaused, approved installations with the matching digest are served; symlinks,
traversal, `manifest.json` and the declared server entry are refused. Responses
use `Cache-Control: private, max-age=31536000, immutable` and `nosniff`.

`plugins.panel.call` takes `{ source, pluginId, method, params? }` and returns
`{ value }`. It has a 30-second worker timeout starting when dequeued. Public
handler failures preserve bounded, redacted reason text. This is a feature-owned
mutation, not a retained choice: browser checkpoints omit its payload, and
reconnect never automatically resends input already submitted. Calls queued
while disconnected may still send their first payload after connecting. An
action interrupted before its completion checkpoint reports an unknown outcome
rather than repeating effects. Confirmed recovery uses a tiny completion
receipt, so arbitrary handler result values are not persisted or reconstructed.
A completed receipt recovered without its cached return value delivers
`{ value: undefined, resultUnavailable: true }` (the `value` property is omitted
on JSON wire). `callPanel()` rejects with "The plugin action completed before
reconnect, but its return value is no longer available." It never reruns that
action or pretends the missing return value was a successful `undefined`.

## Worker runtime and lifecycle

An enabled installation without `runtime.server` is immediately ready and does
not spawn a Worker. A declared server module must export `activate(ctx)`, which
may be async. Use local ESM JavaScript imports. Workers have default-deny
permissions: no network, environment, subprocess, FFI, system, write or external
module-import permissions. Reads are limited to the trusted bootstrap directory
and the plugin installation's read root. State changes use host RPC through
`ctx`, not filesystem writes. Development server invocation needs Deno's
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

Explicit digest approval and Deno Worker permission options are the execution
boundary. Approved user plugins activate in both source and compiled builds;
there is no additional availability gate. `userPluginsAllowed` remains `true`
for wire compatibility, and `userPluginsNotice` is omitted.

## The `ctx` API

Types and event shapes are defined in
[`core/plugins/rpc.ts`](../core/plugins/rpc.ts). These are the complete context
members:

| #  | Member                                                         | Behavior                                                                                                                                                                                                    |
| -- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1  | `pluginId`, `source`                                           | Read-only host-assigned identity.                                                                                                                                                                           |
| 2  | `hooks.on(name, handler)`                                      | Register a sync or async handler for a declared hook; returns an unsubscribe function. Undeclared hooks throw.                                                                                              |
| 3  | `controls.setTooltipMeta(controlID, sessionID, meta)`          | `Promise<void>`; `meta` is `{ lastPingAt?: number }` with a finite numeric timestamp, or `null` to clear. Only declared control IDs are accepted. Metadata is an in-memory projection, not durable storage. |
| 4  | `sessionData.get(sessionID)`                                   | Resolves to `{ value, revision }` or `null`.                                                                                                                                                                |
| 5  | `sessionData.set(sessionID, value, options?)`                  | Replaces the session's entire JSON value. `options` may contain `expectedRevision`. Resolves to `{ ok: true, revision }` or `{ ok: false, code: "conflict" }`.                                              |
| 6  | `actions.commitStopDecision(input)`                            | Atomically commits session state and an optional prompt against a live settled occurrence; see below.                                                                                                       |
| 7  | `diagnostics.warn(message)`                                    | `Promise<void>`; host diagnostics redact paths and likely secrets, sanitize text and truncate it to 256 characters. Do not send sensitive data.                                                             |
| 8  | `timers.setTimeout(fn, ms)`, `timers.setInterval(fn, ms)`      | Managed sync or async callbacks; each returns a cancellation function. A rejected timer callback reports worker failure.                                                                                    |
| 9  | `register(disposer)`                                           | Registers a sync or async cleanup function; returns nothing. Returning a function from `activate` is not a cleanup registration.                                                                            |
| 10 | `renderers.register(id, handler)`                              | Register a render request handler; returns an unsubscribe function.                                                                                                                                         |
| 11 | `panel.handle(method, handler)`                                | Register a panel request handler; returns an unsubscribe function.                                                                                                                                          |
| 12 | `tools.register(name, handler)`                                | Register `(args, toolCtx) => result` for a declared agent tool; returns an unsubscribe function.                                                                                                            |
| 13 | `data.global`, `data.project(projectKey)`, `data.task(taskID)` | Shared scoped JSON storage; see below.                                                                                                                                                                      |

Session data is private to `otk-plugin:<source>:<id>`, with one record per
session. JSON-serialized values are limited to 16 KiB. Revision zero means no
record exists; successful writes increment the revision. Use
`stored?.revision ?? 0` for compare-and-swap, then reread and recompute on
conflict rather than overwriting newer state. Permanent session deletion removes
plugin session data, including for disabled plugins, and prevents late workers
from recreating it.

Invalid or unauthorized RPC arguments reject with a generic host-request error;
they are not necessarily returned as structured decision refusals.

## Request handlers

### File renderers

Declare optional `fileRenderers` alongside `runtime.server`, then register a
handler with `ctx.renderers.register`. File renderers may coexist with composer
controls, supervision hooks, panel/tool handlers and other capabilities. There
is no `file.render` event hook.

```json
{
  "manifestVersion": 1,
  "id": "example",
  "name": "Example renderer",
  "version": "1.0.0",
  "runtime": { "server": "service.js" },
  "fileRenderers": [
    {
      "id": "document",
      "label": "Document",
      "extensions": [".example"],
      "supportsLineHighlight": true
    }
  ]
}
```

```js
export function activate(ctx) {
  ctx.renderers.register(
    "document",
    function render({ rendererId, name, text }) {
      return { html: "<p>Example document</p>", title: name };
    },
  );
}
```

At most four renderer declarations are accepted. IDs use the plugin ID pattern
and are unique per plugin. Labels are 1-80 printable ASCII characters.
Extensions are 1-16 entries matching `/^\.[a-z0-9][a-z0-9+-]{0,15}$/`
(case-insensitive input, normalized lowercase), unique across the plugin.
`supportsLineHighlight` is boolean and defaults to `false`; `runtime.server` is
required for nonempty declarations.

The server resolves enabled, unpaused, valid and approved candidates per
extension: user before built-in, then ascending plugin ID, then declaration
order. It publishes only the effective winners in
`PluginCatalogSnapshot.fileRenderers`. The client consumes this map through
`plugins.fileRendererFor(nameOrPath)` rather than reimplementing precedence.
Disabling a plugin fences in-flight results before worker teardown.

Handlers receive `{ rendererId, name, text }`, never a canonical host path.
Return `{ html: string, title?: string }` or `null` to try the next candidate.
Files are limited to 2 MiB of UTF-8 input; HTML output is limited to 8 MiB.
Requests use the shared request FIFO with a five-second timeout starting on
dequeue, immediate worker restart on timeout, and content-hash failure
memoization. Failure and oversize previews show a notice and source/raw-file
fallback, not a blank frame. All candidates abstaining serves raw bytes.

Plugin HTML is inert JSON in a dedicated preview shell and passes directly
through `DOMPurify.sanitize` before insertion. Relative images and file links
resolve beside the logical document. Embedded relative file links open through
OTK's file commands; standalone tabs navigate normally. Plugin-rendered files
accept `?raw=1` or `?download=1` on both query and path routes, with raw ETags.
Rendered shells use `Cache-Control: private, no-store`, without ETags. Native
HTML retains its canonical-symlink redirect and document-query behavior.

The built-in **Markdown Renderer** supports `.md` and `.markdown`: GFM tables,
task lists, YAML frontmatter, Obsidian callouts, `==highlights==`, Unicode
heading anchors, Shiki code highlighting with Copy/Wrap controls, Mermaid and
KaTeX. Markdown opens Preview first, including line links; Source remains
available. Line hashes `#L10` and `#L10-L12` select the smallest enclosing
rendered blocks or exact code lines. Theme changes propagate into embedded
previews and diagrams. Disabling the plugin restores raw Source and new-tab
responses; an explicit Source selection survives re-enabling.

Panel and renderer handlers receive one input value; tool handlers receive
`(args, toolCtx)`. All may return a value or a promise. Names must be nonempty
and unique within each kind; duplicate registration throws. Unsubscribing
removes only that registration.

```js
export function activate(ctx) {
  async function loadPanel(input) {
    return await ctx.data.project(input.projectKey).get("settings");
  }
  ctx.panel.handle("load", loadPanel);
}
```

OTK calls handlers through
`host.request(source, pluginId, kind, name, input, options?)`, where `kind` is
`"render"`, `"panel"` or `"tool"`. Requests share one per-plugin FIFO lane,
separate from supervision hooks, with at most 32 queued requests in addition to
the in-flight request. The timeout starts on dequeue, not enqueue. Defaults are
5 seconds for render, 30 seconds for panel and 600 seconds for tool. Options are
`signal`, `timeoutMs`, `restartOnTimeout` and `failureKey`.

Handler failures return their actual error message, truncated to 1000
characters; they do not crash the Worker. Missing handlers reject with
`Handler not registered: <kind>:<name>`. Nested `ctx` host calls work from
request handlers without arming the supervision silence deadline.

Aborting a queued request removes it. Aborting an in-flight request rejects with
`AbortError`; a non-restarting timeout rejects with `Plugin request timed out`.
Both immediately start the next queued request. The old JavaScript handler can
still wind down, but its later host RPCs are rejected and its eventual response
is discarded. Already committed effects cannot be undone. Host operations
already awaiting work receive request-scoped authority that becomes invalid on
abandonment.

With `restartOnTimeout: true`, the host terminates the Worker and restarts it
immediately, without increasing crash backoff. Other queued requests reject with
retirement errors. If supplied, `failureKey` memoizes the timed-out input for
the current plugin digest/policy, rejecting repeats immediately. The memo holds
at most 64 keys and clears on digest change or policy restart.

## Shared scoped data

`ctx.data.global`, `ctx.data.project(projectKey)` and `ctx.data.task(taskID)`
expose the same methods. They are private to `(source, pluginId)` but shared
across the plugin's handlers and sessions. A project key is an explicit
plugin-selected string, not an implicit selected session. Keys must be nonempty,
at most 200 characters, with no NUL and well-formed UTF-16 (`isWellFormed()`).
Project keys and task IDs allow at most 512 characters with the same
constraints.

| # | Method                                   | Result                                                                                              |
| - | ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 1 | `get(key)`                               | `{ value, revision }` or `null`.                                                                    |
| 2 | `set(key, value, { expectedRevision }?)` | `{ ok: true, revision }` or `{ ok: false, code: "conflict" }`. JSON value maximum: 64 KiB in UTF-8. |
| 3 | `delete(key, { expectedRevision }?)`     | `{ ok: true, deleted }` or `{ ok: false, code: "conflict" }`. An absent-key delete is a no-op.      |
| 4 | `list(prefix?, limit?)`                  | Sorted `{ key, value, revision }[]` with a literal prefix. Default limit 100; allowed range 1..500. |
| 5 | `batch(ops)`                             | `{ ok: true, results }` or `{ ok: false, code: "conflict", key }`.                                  |

An absent key has revision zero. A write increments its current revision;
deleting removes its revision history. Recreating therefore accepts
`expectedRevision: 0` and writes revision 1. Revisions identify the current
record, not a persistent deletion epoch.

A batch contains 1..64 distinct keys. Operations are
`{ op: "set", key, value, expectedRevision? }` or
`{ op: "delete", key, expectedRevision? }`. Duplicate keys throw
`Duplicate key in plugin data batch`. All payloads and CAS checks are validated
before any writes, in one synchronous transaction. Success results preserve
operation order and contain `{ key, op: "set", revision }` or
`{ key, op: "delete", deleted }`. Any invalid payload or conflict leaves the
entire batch unchanged.

Storage uses the existing `plugin_storage` table: `data:global:<key>` or
`data:project:<encodeURIComponent(projectKey)>:<key>` or
`data:task:<encodeURIComponent(taskID)>:<key>`. Permanent session deletion
touches only `session:` keys, never this shared data.

Successful sets, actual deletes and mutating batches publish invalidations only
after commit. A batch emits one invalidation, not one per key. No-op deletes,
no-op batches, conflicts and rollbacks emit none.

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
| 6 | `plugins.data` frame     | `{ t: "plugins.data", source, pluginId, scope, revision }`; scope is `{ kind: "global" }`, `{ kind: "project", projectKey }` or `{ kind: "task", taskID }`.                                                 |

The client plugin model exposes `onDataChanged(listener)`, returning an
unsubscribe function. Listeners receive `plugins.data` frames and
`{ t: "reconnect" }` on supported welcome/reconnect, so open views reread their
data. Invalidation revisions increase in memory per `(source, pluginId, scope)`
and reset on server restart. They are not record CAS revisions or durable
cursors. There is no data snapshot frame.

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

## Agent tools and skills

Declare `tools` and register each handler in `activate(ctx)`. A nonempty tools
array requires `runtime.server`. Skills do not require a Worker: OTK serves
their approved installation bytes directly.

| # | Declaration         | Validation                                                                                                                                                                                                                |
| - | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | `tools`             | Optional array, at most 32 unique names matching `^[a-z][a-z0-9_-]{0,47}$`. The combined `otk_<pluginId>_<name>` length must not exceed 64.                                                                               |
| 2 | Tool `description`  | Required printable ASCII, 1..512 characters.                                                                                                                                                                              |
| 3 | Tool `inputSchema`  | Required plain JSON object with `type: "object"`, at most 16 KiB UTF-8.                                                                                                                                                   |
| 4 | Tool `readOnlyHint` | Optional boolean, default false. An annotation, not an authorization boundary.                                                                                                                                            |
| 5 | `skills`            | Optional array, at most 8 unique names matching the plugin ID pattern.                                                                                                                                                    |
| 6 | Skill `path`        | Contained relative directory, at most 200 printable ASCII characters. No empty, `.` or `..` segments, trailing slash, backslash, `:`, `%`, `?` or `#`.                                                                    |
| 7 | `SKILL.md`          | Required valid UTF-8, at most 64 KiB, starting with YAML frontmatter whose `name` matches the declaration and whose nonempty `description` is at most 512 characters. Companion files are captured with the installation. |

Tool handlers receive trusted context:

```ts
interface ToolContext {
  sessionID?: string; // OTK-qualified session identity, not a native ID
  taskID?: string;
  taskName?: string;
  directory: string; // Native session location
  projectKey: string; // Project storage identity, matching panel project context
  instanceID: string; // Owning host/container harness instance
}
```

Tools without session attribution omit the optional fields; never assume a task
exists. Return JSON, text, or
`{ content: [{ type: "text", text: "..." }], isError?: boolean }`. Thrown errors
become bounded `isError: true` results. Calls use the shared Worker FIFO and a
600-second dequeue timeout; cancellation fences later host effects but cannot
undo committed writes.

On OpenCode V2, OTK attaches one server named `otk-<pluginId>` per demanded
instance/directory using Client-MCP WebSockets. Opening, prompting or running a
session creates demand. When no sessions remain active or subscribed, the
attachment expires after five minutes. Disable removes it immediately. Worker
recovery keeps the attachment stable; tool calls return
`Plugin is restarting; retry shortly.` until it recovers. Native location
reloads reconnect automatically. Harnesses without tool-host support do not
receive agent tools; their panels and storage still work.

Opening or subscribing to a session attaches plugin tools proactively. A first
prompt sent directly to an idle, unsubscribed directory can start before the
asynchronous Client-MCP handshake finishes: OpenCode exposes no
client-attachment readiness signal. Subsequent turns and subscribed sessions
have tools attached.

OpenCode exposes the server as a Code Mode namespace, for example
`tools["otk-ticketing"].ticket_create(...)`. Native direct tool naming preserves
the hyphen in `otk-ticketing_ticket_create`; callers should use the tool names
advertised by their runtime rather than constructing them.

OTK includes skill names/descriptions in MCP `initialize.instructions` and
automatically adds a read-only `read_skill({ name, file? })` tool unless the
plugin declared its own. The default file is `SKILL.md`. Companion paths are
relative to that skill directory; traversal, unknown files and invalid UTF-8 are
rejected. This works with host and container V2 sessions without editing
`opencode.jsonc`, enabling experimental flags or restarting the native service.
These skills are delivered through MCP, not OpenCode's native `/skills` menu.

## Complete Ticketing plugin example

Create these files in `<state-dir>/plugins/ticketing/`, restart OTK to discover
the directory, then enable **Ticketing** in Settings > Plugins to approve its
digest. After any edit, enable it again to approve the changed tree.

### `manifest.json`

```json
{
  "manifestVersion": 1,
  "id": "ticketing",
  "name": "Ticketing",
  "version": "1.0.0",
  "description": "A project board shared by people and agents.",
  "license": "MIT",
  "runtime": { "server": "service.js", "client": "panel.js" },
  "ui": {
    "panels": [{
      "id": "board",
      "title": "Tickets",
      "icon": "ticket.svg",
      "styles": "panel.css"
    }]
  },
  "tools": [
    {
      "name": "ticket_create",
      "description": "Create a project ticket.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "title": { "type": "string" },
          "body": { "type": "string" }
        },
        "required": ["title"]
      }
    },
    {
      "name": "ticket_list",
      "description": "List project tickets.",
      "readOnlyHint": true,
      "inputSchema": { "type": "object" }
    },
    {
      "name": "ticket_update",
      "description": "Update a ticket status.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "id": { "type": "string" },
          "status": {
            "type": "string",
            "enum": ["open", "in_progress", "review", "done"]
          }
        },
        "required": ["id", "status"]
      }
    }
  ],
  "skills": [{ "name": "ticketing", "path": "skills/ticketing" }]
}
```

### `service.js`

The shared functions serve both the panel and agent tools. Ticket allocation
atomically increments a counter and creates the ticket; concurrent updates never
overwrite another writer.

```js
export function activate(ctx) {
  async function createTicket(projectKey, { title, body = "" }) {
    if (typeof title !== "string" || !title.trim()) {
      throw new Error("A ticket title is required");
    }
    const store = ctx.data.project(projectKey);
    for (let attempt = 0; attempt < 5; attempt++) {
      const counter = await store.get("meta:seq");
      const next = (counter?.value ?? 0) + 1;
      const ticket = { id: `T-${next}`, title, body, status: "open" };
      const saved = await store.batch([
        {
          op: "set",
          key: "meta:seq",
          value: next,
          expectedRevision: counter?.revision ?? 0,
        },
        {
          op: "set",
          key: `ticket:${ticket.id}`,
          value: ticket,
          expectedRevision: 0,
        },
      ]);
      if (saved.ok) return ticket;
    }
    throw new Error("Tickets changed concurrently; retry");
  }
  async function listTickets(projectKey) {
    return (await ctx.data.project(projectKey).list("ticket:", 500)).map((
      row,
    ) => row.value);
  }
  async function updateTicket(projectKey, { id, status }) {
    if (!["open", "in_progress", "review", "done"].includes(status)) {
      throw new Error("Invalid status");
    }
    const store = ctx.data.project(projectKey);
    const current = await store.get(`ticket:${id}`);
    if (!current) throw new Error("Ticket not found");
    const ticket = { ...current.value, status };
    const saved = await store.set(`ticket:${id}`, ticket, {
      expectedRevision: current.revision,
    });
    if (!saved.ok) throw new Error("Ticket changed concurrently; retry");
    return ticket;
  }
  ctx.panel.handle("list", ({ projectKey }) => listTickets(projectKey));
  ctx.panel.handle(
    "create",
    ({ projectKey, ...input }) => createTicket(projectKey, input),
  );
  ctx.panel.handle(
    "update",
    ({ projectKey, ...input }) => updateTicket(projectKey, input),
  );
  ctx.tools.register(
    "ticket_create",
    (args, toolCtx) => createTicket(toolCtx.projectKey, args),
  );
  ctx.tools.register(
    "ticket_list",
    (_args, toolCtx) => listTickets(toolCtx.projectKey),
  );
  ctx.tools.register(
    "ticket_update",
    (args, toolCtx) => updateTicket(toolCtx.projectKey, args),
  );
}
```

### `panel.js`

This example deliberately keeps typed titles when switching projects or when a
request fails. Successful submission clears only the submitted title; later
edits remain intact. Disposal does not discard the saved browser draft.

```js
export function mountPanel(root, ctx) {
  const draftKey = `ticketing:${ctx.source}:draft`;
  const title = document.createElement("input");
  title.placeholder = "Ticket title";
  title.setAttribute("aria-label", "Ticket title");
  title.value = localStorage.getItem(draftKey) ?? "";
  title.oninput = () => localStorage.setItem(draftKey, title.value);
  const create = document.createElement("button");
  create.textContent = "Create ticket";
  const status = document.createElement("output");
  const list = document.createElement("div");
  root.append(title, create, status, list);
  let generation = 0;
  function failed(error) {
    if (!ctx.signal.aborted) status.textContent = error.message;
  }
  async function refresh() {
    const version = ++generation;
    const project = ctx.project();
    list.replaceChildren();
    if (!project) {
      status.textContent = "Select a project to view tickets.";
      return;
    }
    status.textContent = "Loading tickets...";
    const tickets = await ctx.call("list", { projectKey: project.projectKey });
    if (ctx.signal.aborted || version !== generation) return;
    status.textContent = tickets.length ? "" : "No tickets yet.";
    list.replaceChildren(...tickets.map((ticket) => {
      const row = document.createElement("div");
      row.className = "ticketing-row";
      const label = document.createElement("span");
      label.textContent = `${ticket.id}: ${ticket.title}`;
      const select = document.createElement("select");
      select.setAttribute("aria-label", `Status for ${ticket.id}`);
      for (const value of ["open", "in_progress", "review", "done"]) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = value;
        select.append(option);
      }
      select.value = ticket.status;
      select.onchange = () => {
        ctx.call("update", {
          projectKey: project.projectKey,
          id: ticket.id,
          status: select.value,
        })
          .then(refresh).catch(failed);
      };
      row.append(label, select);
      return row;
    }));
  }
  create.onclick = async () => {
    const project = ctx.project();
    if (!project) return;
    const submitted = title.value;
    create.disabled = true;
    try {
      await ctx.call("create", {
        projectKey: project.projectKey,
        title: submitted,
      });
      if (title.value === submitted) {
        title.value = "";
        localStorage.removeItem(draftKey);
      }
      await refresh();
    } catch (error) {
      failed(error);
    } finally {
      create.disabled = false;
    }
  };
  ctx.onProjectChange(() => refresh().catch(failed));
  ctx.onDataChanged(() => refresh().catch(failed));
  refresh().catch(failed);
}
```

### `panel.css`

```css
.ticketing-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2);
  border-bottom: 1px solid var(--otk-border);
  color: var(--otk-fg);
}
```

### `ticket.svg`

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
  <path fill="none" stroke="currentColor" stroke-width="2"
        d="M4 5h16v5a2 2 0 0 0 0 4v5H4v-5a2 2 0 0 0 0-4V5Z"/>
</svg>
```

### `skills/ticketing/SKILL.md`

```markdown
---
name: ticketing
description: Create and maintain project tickets while doing work.
---

Load the board with ticket_list before choosing work. Create a ticket with
ticket_create before starting new work. Set its status to in_progress, then
review, and finally done after verification. Never invent completion. Use
read_skill with file "references/statuses.md" for status definitions.
```

### `skills/ticketing/references/statuses.md`

```markdown
# Ticket statuses

open: not started. in_progress: currently being worked on. review: awaiting
review or final verification. done: completed and verified.
```

To keep additional task-specific state, use `ctx.data.task(toolCtx.taskID)` when
`taskID` exists. Browser panels can obtain the same ID from `ctx.task()` or
`ctx.session()?.taskID` and pass it to their server handlers. Writes to either
project or task storage publish `plugins.data`, so the open board refreshes
after agent calls just as it does after human actions.
