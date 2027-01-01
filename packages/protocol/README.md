# @otk/protocol

`projectPlacement` is shared by server archive membership and client layout;
client re-exports it. The pending C3 behavior is unchanged: working/blocked
removed checkouts stay live, while unknown-repository checkouts have no
fabricated live parent. `archiveEntityID` uses a recorded remote group, the
instance-qualified native repository identity (legacy: native ID), or the shared
unknown-repository sentinel for that disclosure. Archive state comes from
EntityStates' checkout memberships and changes with their states, forms and
repository identity; clients do not roll up archive rows.

## Compatibility and deployments

Protocol 29 publishes root-owned task membership and reversible task visibility.
It fences older clients that would interpret a closed saved task as an open tab
or reconstruct membership using checkout scope. The `tasks.destination` read
admits only the keyed session ancestry; `tasks.open` validates that destination
and its close revision at the mutation boundary. Unassigned hierarchy nodes
still emit `visibility: "legacy"` for early protocol 29 peers. Current
Discovered consumers use the root membership verdict, not that compatibility
marker.

Protocol 30 changes `programs.assign` with `program: null` to clear the explicit
choice instead of pinning the project to Other. The server resolves the
effective membership; a project in Other has no entry in `members`.

Protocol 31 makes `navigation.default` return a destination and the reason the
remembered location was kept or replaced, rather than a bare session ID.

Protocol 32 replaces `permission.reply`'s fixed `reply` enum with the opaque
`optionId` chosen from the ordered `PermissionRequest.options`. A paired client
renders the supplied labels; automatic approval selects by semantic kind.

`PROTOCOL_VERSION` changes only for incompatible wire changes. New optional
fields and ignorable additive messages do not require a bump while existing
consumers retain their contract. `EntityState.stateSince` is an additive
optional wall-clock ms timestamp published on `project` entities; older clients
ignore it. The optional entity map and ignored entity operations in 4b785f13 did
not require its 20-to-21 bump; 21 remains unchanged.

An incompatible hello receives
`{t:"error",code:"protocol",reason:"client-outdated",protocol,build}` before a
normal WebSocket close; the discriminator stays stable for already-open older
clients. `build` is the served bundle identity (a hash of `index.html`), also
provided in the page bootstrap and welcome as `sidecar.build`. The welcome's
`sidecar.instance` changes per process start. The connection owner compares
them: a different build of the page's server means its code is outdated; a new
instance with the same build is a restart. Protocol 25 lets older tabs that
check only the protocol receive the legacy error once and Reload through their
existing path. Reload checkpoints feature-owned unsaved state, checks that the
server is reachable, then navigates. Refusal leaves the page and work intact.
Restored mutation identities resume their original receipt, never a new send.

`ascendingID(prefix)` owns time-ordered record identities: twelve hexadecimal
time/counter characters followed by fourteen base62 random characters. Browser
pending sends and both native prompt fallbacks share this owner and encoding,
compatible with opencode's ascending identifiers. Counter overflow and clock
rollback retain local creation order. Native-created identities remain
unchanged; parts and sessions without caller IDs continue to use native API
generation. The architecture gate rejects private native-prefix encoders and
submission random-ID fallbacks. Request, diagnostic and local UI UUIDs are
separate.

`randomID()` is the shared RFC 4122 v4 identity owner for browser code. It uses
`crypto.getRandomValues`, available on plain HTTP as well as HTTPS. `sha256()`
owns UTF-8 SHA-256 with a dependency-free fallback when Web Crypto is absent.
Request fingerprints retain their exact stored/equality format. Highlighting
also borrows SHA-256, retaining the same local cache keys rather than
introducing a second hashing algorithm. The browser-capabilities architecture
gate follows runtime imports and worker URLs. It checks `crypto.randomUUID` (use
`randomID`), `crypto.subtle` (allowed only in `packages/protocol/hash.ts`) and
`navigator.clipboard` (allowed only in `packages/ui/clipboard.ts`). It is not a
complete secure-context API inventory: other APIs, such as
`navigator.storage.estimate()`, still need a separate plain-HTTP assessment.

`PROMPT_HISTORY_LIMIT` owns the global recall candidate/retention window.
`MAX_UPLOAD_BYTES` owns the immutable per-upload limit; `AttachmentPolicy`
describes injected aggregate reference/byte/concurrency admission. Recall and
upload preparation consumers share these feature bounds instead of copying
numeric limits. Protocol17 resolves recalled bytes through
`history.attachments {refs}` and returns `{items:[{ref,part}]}`; the old point
wire method is removed. Public native one-reference facades may still delegate
to the batch port. Welcome advertises the injected attachment policy plus the
immutable per-upload bound.

`MAX_SESSION_TITLE` owns rename validation, native-input bounds and safe failure
copy. `ACTIVITY_PAGE_SIZE` owns the application journal page, while the store
accepts an explicit lookahead count. `PathSemantics` names the server's lexical
POSIX/Windows flavor without consulting browser platform information.

The request-service contracts export `RequestRef`, `RequestControl`,
`RequestEvent`, progress/failure facts and injected request policies
independently of the currently selected wire union. `RequestReceipts` is
declaration-mergeable: features contribute exact allowlisted metadata rather
than arbitrary results. `OperationContext` carries action identity, lifecycle
cancellation, progress, effect fence and typed checkpoint ports.
`OperationFailure` distinguishes a definite rejection from unavailable reads and
unknown effect outcomes; its cause is diagnostic. `canonicalRequest` rejects
unsupported/nonfinite JSON inputs and `requestFingerprint` hashes their equality
representation asynchronously.

`FailureFacts.action` is an opaque identity, never display copy. Consumers
resolve it through their selected descriptions. Optional `actionLabel` carries
an explicit feature-authored public description; an unresolved key without one
receives plain generic wording rather than exposing its identity. Reasons,
routing facts and diagnostic identity retain their existing meaning.

Shipped metadata receipt contracts live beside their feature contracts and are
composed into `RequestReceipts` by interface inheritance, following `RpcMethods`
and the JSR-compatible preference pattern. Task/project records, selected
preference snapshots, seen clocks and approval policy snapshots are explicit
metadata; body, history and catalog reads contribute no durable result payload.
External consumers may augment the same open receipt interface.

Harness-neutral OTK wire contracts and shared helpers, with no runtime
dependencies. This package does not connect to a harness or sidecar, parse
markdown, store data, or render a UI.

`ContextMessage` carries non-conversation records without creating prompt,
recall, queue, revert-count, next-prompt or Timeline anchors. A context record
may separately supply a native `RevertBoundary` with affected message/prompt
counts. `ExternalPart.name` is an open harness-qualified kind, not a central
native-kind union. Its optional `Activity` supplies title, detail, generic tone,
row/boundary layout, outgoing direction, disclosure category, parameters,
rendered blocks, child reference and a safe icon hint. Native state keys and
labels belong to the producer; active/terminal facts are nullable and unknown
never means success. `completion.placement: "footer"` declares normal completion
owned by a reply footer, independently of native kind or title. Original facts
remain available for inspection; Activity has no general visibility/hidden
policy.

Messages, parts and tool calls optionally retain `NativeSource`: bounded
preview, original byte size, explicit truncation and optional exact text
`payload`. Copy uses that payload, not the preview or rendered body. Normalized
typed fields accompany source rather than replacing it. `ToolResult` also
supports `kind: "blocks"` for adapter-decoded prose; literal tool/file output
keeps its existing representation. These plain JSON shapes use the existing
content-operation wire serialization, without a parallel content codec.

Terminal assistant and context records carry `outcomeTime`, separately from
working-duration evidence. The native producer supplies a known instant and its
source, or an explicit unknown reason. `outcomeTime()` selects normalized
completion, error, last-part or terminal-event clocks without borrowing message
start, observation or session-update time. Consumers do not reconstruct it.

`errorMessage(unknown)` supplies nonempty feedback without assuming a thrown
value is an Error; strings and string-valued messages are preserved, other
values are encoded when possible, and unrepresentable values use
`Unknown error`. `normalizeError(unknown)` preserves actual Error identity
(including codes and stack), wrapping other values with their original value as
cause for Error-only ports. Transport and presentation failure boundaries share
these helpers.

## Public API

An inbox session entity optionally carries a running terminal owner count in
`dependencies`, independently of its native supervision. Aggregate
`ProjectStatus` adds `dependencies` between working and none; scalar project
facts carry optional checkout-based `dependencies` counts. TerminalInfo may
include `checkout` and `ownerSessionID`; existing session-targeted terminal RPCs
resolve that session's authoritative checkout. These additions use the existing
inbox envelopes and protocol 20 with the paired bundled client, not a claim of
compatibility with an older lamp renderer. No seen or storage contract changes.

`SessionHierarchyNode` separates global `familyID`/`rootID` and ancestry
coverage from checkout-local `anchorID`/`projectDirectory`, task membership and
mandatory visibility. Core publishes it on index metadata, session metadata and
structural list rows. Membership follows the proven root across checkouts;
unknown ancestry stays pending. Stored `tasksFollowParent` preferences no longer
change membership. `tasks.destination` resolves a session, and `tasks.select`
resolves a task's current member. `tasks.close` changes visibility without
removing membership; `tasks.open` uses the observed close revision.

An unassigned membership carries the proven root ID. Readers use
`discoveredRootID` / `isDiscoveredRoot`; the former `visibility` metadata is no
longer needed. `rootDirectory` and task entities keyed `discovered/<checkout>`
are additive scoped facts. These entities carry optional `discovered` root and
member counts alongside the ordinary lamp and clock. A current paired client
uses those counts for the project tab. `tasks.moveSession` atomically changes
one proven root's anchor and returns its destination task, or null for
Discovered.

Import only `@otk/protocol`; `mod.ts` is the single public entry point.

| API                                                            | Purpose                                 |
| -------------------------------------------------------------- | --------------------------------------- |
| `ClientFrame`, `ServerFrame`, `HarnessState`                   | WebSocket frames and connection state   |
| `ContentSession`, `Message`, `Part`, `Block`, `ContentOp`      | Session content and incremental updates |
| Tool, diff, permission and question types                      | Harness-neutral structured content      |
| `IndexEntry`, `IndexOp`                                        | Live session index                      |
| `RpcMethods`, `RpcMethod`, `RpcParams`, `RpcResult`            | Open RPC contracts and derived names    |
| `Preferences`, `DEFAULT_PREFS`, `isPreference`                 | Preference contract and validation      |
| `HistoryEntry`, `sameParts`, `sameHistory`, `mergeHistory`     | Prompt history equality and merging     |
| `ErrorObservation`, `SessionErrorState`, `sessionErrorMessage` | Reconciled error observations           |
| `SessionLookup`, `sessionAncestors`, `belongsToSession`        | Cycle-safe session families             |
| `FrecencyEntry`, `frecency`                                    | Daily-decayed file scores               |
| `isPermissionOp`, `isAttentionOp`                              | Content operation classification        |
| `PROTOCOL_VERSION`, `SIDECAR_VERSION`                          | Existing wire and sidecar versions      |
| `MAX_CLIENT_FRAME_BYTES`, `checkClientFrameSize`               | Combined UTF-8 client frame budget      |

The library package version is `0.1.0`, independently of OTK's
`SIDECAR_VERSION = "0.1.0-beta.2"`. The wire protocol version is `17`, including
host-persisted keymap, Dark/Light/System theme and four notification channel
preferences. The canonical hello version field remains `protocol`.

Protocol17 retains provider-qualified session identities, validated by the
dependency-free `isSessionID` helper
(`<three-letter code>v<major>-<native id>`). Both session and root references
use this grammar; message, part, task, request and model identities remain
separate. Older protocol peers must reload the bundled browser rather than send
incompatible frames or bare session identities to a newer server.

Inbox baselines carry `{generation,revision,inbox}` in `inbox.snapshot` and
`inbox.get`. Live `inbox.patch` frames contain only keyed changes, with
`revision=from+ops.length`. The inbox owner alone reduces `InboxOp`; the session
index owner alone reduces `IndexOp`. Gaps retain last-good metadata and acquire
a complete baseline rather than inventing missing state.

Protocol 21 adds the per-user `InboxSnapshot.entities` map, keyed by
`entityKey(kind, id)`; Protocol 34 unifies all live, startup, baseline, and
selection entity-state delivery onto the single `inbox.entities` stream gated by
one monotonic `entityRevision` fence. `EntityState` separates a session's own
state from task, checkout, project, archive and global rollups. Counts retain
unseen independently of the winning state. Session evidence carries work,
effective inputs, scoped descendants and optional body-free request identities.
Only the client request-lifetime owner supplies `arrivedAt`, in its local clock
domain, for per-request presentation grace; server evidence does not invent that
clock. Legacy projections remain during migration.

The inbox's per-user `supervision` map and keyed `supervision` operations
publish `needsYou | working | finishedUnseen | none`, with the proven terminal
token. Adapters contribute neutral `SupervisionEvidence` identities and
inventory freshness; only the core supervision owner interprets them. Legacy
lifecycle status is not a lamp input. `sessions.seen` requires the captured
displayed terminal, so delayed acknowledgement cannot consume a newer finish.
Protocol 25 adds `sessions.acknowledge`: the server captures published unseen
terminals for a task's Finished helpers or the full session subtree across
checkouts, then returns the acknowledged session IDs and terminals. The same
per-user watermarks back both methods. `SessionEvidence.helper` replaces
`awaitingDelivery`; the three helper dispositions are `running`, `needsYou`, and
`finished`. Seen helpers leave the roster unless they are working or need input.

`SupervisionEvidence.delivered` carries a proven parent receipt and exact
covered terminal. The supervision owner's explicit `unseen` fact includes this
shared acknowledgement without manufacturing a user view. Work/input priority
and finish/outcome history remain independent. Consumers treat missing `unseen`
on older injected projections as false, never reconstruct it from finish/seen
maps.

An additive `summaries` map and `summaryRevision` baseline field publish scalar
`ProjectSummary` facts. The additive `inbox.summaries` message carries keyed
replacements under an independent from/revision sequence; older consumers can
ignore it. Status/count/recency authority is current, stale or unknown, and
unknown values are nullable. Session entries continue unchanged until scoped
publication is selected.

The optional `catalogs` capability contributes `catalogs.watch {directory}`,
`catalogs.demand {directory,kinds,intent,held?,streamed?}` and
`catalogs.refresh {directory,kinds?}`. A watch is passive; demand distinguishes
warm-up from consumer intent, while refresh replaces selected or already
demanded kinds. A watch is a connection-bound, explicitly releasable request
lease. `DirectoryCatalogKinds` and `CatalogChunkKinds` compose open per-feature
interfaces from `catalogs/`. `createCatalogCodecs()` selects the shipped codecs;
independent consumers inject additional codecs without editing transport
dispatch. Metadata snapshots expose preparing/ready/unavailable and last-good
values. Contiguous `catalog.chunk` transfers stage one complete kind before
publication; chunks never expose a partial usable list. Catalogs declare server
path style and canonical file paths.

A demand returns how each kind's read ended, so its caller never depends on a
stream frame. `CatalogDemandAnswer` carries the catalog's instance, generation,
revision, paths and offered kinds, and per demanded kind one outcome: `value`
with the complete items for the kind's codec, `held` when the optional
`held {kind: {generation, revision}}` parameter names the current value, `ready`
without a value when `streamed: true` says that a watch delivers it, or `failed`
with the published failure. Clients list only completely received values as
held, and ask again without `streamed` for a `ready` value that their stream
didn't deliver. The server decides from these parameters alone, never from what
it has streamed. Answer revisions are ordered with snapshot and chunk revisions;
the stream carries what changes afterwards. A server or harness port that
answers only on the stream returns null. Like every read result, an answer is
never stored with its request.

An optional `catalog.chunk.state: "refreshing"` marks one complete last-good
value restored from the server's per-instance, per-directory snapshot. Old
clients can consume the same chunks as before. The new client shows the retained
value during replacement without treating it as a completed native acquisition.

The additive `project` and `repository` directory kinds carry harness-provided
project identity/avatar and working-folder branch/change facts. They share the
existing catalog watch, demand, chunk and invalidation lifetimes. Native color
names are resolved to concrete colors in the plugin; shared UI interprets no
native repository or VCS kinds. Machine identity is present only when reported.

The optional `projectEdit` capability supplies captured project settings and
writable fields through `project.settings` and `project.update`. Name, icon,
color and worktree startup script remain native facts. Plugins provide color
choices and startup-variable hints; unsupported fields are absent. Native
updates are fenced and re-read before confirmation. Durable receipts retain only
project identity and field hashes, never uploaded images or script bodies. V1's
current-project endpoint selects identity only; both settings and chip metadata
read the authoritative project inventory rather than its cached fields. Project
summaries carry scalar native name/color from the same native inventory, so
sidebar labels refresh without per-row catalog demand. Permission policy is not
part of project editing.

`frecency.list` returns `{directory,revision,entries}`. Committed
`frecency.patch` frames carry keyed upserts/removals, including removals grouped
by the original directory when global retention prunes another directory.

`CommandOption` can contribute a semantic action binding, adapter-defined name
priority, an unavailable reason, and a skill-name conflict reason. These are
neutral catalog data; native vocabulary and precedence live only in each
harness. `CommandInput.skill` explicitly selects a skill independently of a
same-named server command.

Shell and command inputs accept an optional native-compatible `messageID` from
the shared identity owner. Their `SubmissionReceipt` is accepted/queued with the
correlated native message ID, or unconfirmed with a reason when the native API
cannot correlate its message. Completion receipts retain that metadata across
replay, never input or attachment bodies. Older completion-only receipts remain
readable as unconfirmed, not fabricated commitment. Native acceptance and the
client's canonical transcript commitment are distinct observations.

`ModelCatalog.defaultState` distinguishes a reported configured default from
unknown, and `free` is `boolean|null`. Search pattern/count, diff path and todo
priority may be absent; unknown diff status is explicit.
`ToolBase.selectionIntent` can carry an adapter-reported neutral agent choice.
`message.clock` refines an existing message's last-output clock through the
ordinary ordered content channel; it cannot create a missing message or change
terminal state.

`session.messages` accepts `MessagePageInput` (`sessionID`, optional opaque
`before`) and returns `MessagePage`, not an array. `MESSAGE_PAGE_SIZE` is ten;
only `older: null` proves exhaustion. Pages carry coordinated session metadata,
`LatestPrompt`, turn boundaries/readiness and bounded clocked catchup.
`ContentClock` separates an epoch from its increasing sequence; content frames
carry that clock unchanged. Attention remains outside transcript sequencing.
`StreamStamp` identifies source generation/version and append authority;
`part.blocks.baseVersion` must match the previous published checkpoint exactly.
Text and reasoning `pending`, when present, is the raw display tail and its
absolute first unsettled block slot. `blocks` retains the exact parsed
checkpoint for other consumers. A `part.blocks` operation replaces or clears
`pending` together with its exact block suffix, including a terminal edge with
no new text.

`MessagePolicy` has no library defaults. The composing application supplies
`prefetchms`, `prefetchbytes`, `coolms`, `preloadms`, `concurrency`,
`replayops`, `replaybytes`, and `retryms` through `welcome.messages` or an
explicit standalone connection policy. `messagePolicy` strictly validates
positive safe integers, rejects unknown keys and requires room for replay
bookkeeping.

`RpcMethods` is an open interface containing each shipped method's wire `params`
and `result`. A feature declares additional entries beside its code using
`declare module "@otk/protocol" { interface RpcMethods { ... } }`. `RpcMethod`,
`RpcParams<M>` and `RpcResult<M>` derive from that interface; there is no
separate method-name list. Import the feature's contract in both server and
client consumers. `Rpc.call` infers its result from the method name, and the
application core checks registrations against that same contract.

`Preferences` is a declaration-mergeable composition of feature schemas. Each
shared feature module in `preferences/` owns its schema and contributes its own
default, validator and label through `PreferenceRegistry.register`. Registry
machinery imports no features. `createPreferences()` selects the shipped owners
into a fresh registry; `preferences`, `DEFAULT_PREFS` and `isPreference` expose
the shipped composition. An extension augments `Preferences` beside its
registration, and supplies the same selected registry to its server policy and
UI consumers. Register before constructing storage or mounting UI. `defaults()`
derives the selected snapshot; `validate` delegates only to the registered key's
validator. No coercion occurs. Optional display controls/ordering supply both
menu controls and command actions. Separate optional settings
group/order/control metadata supplies the selected registry's settings sections;
settings-only controls do not acquire Display command contributions. Both
presentations validate and freeze the same control contract. Toggles may declare
`onValue`/`offValue` to preserve a legacy stored representation while checked
means on; absent mappings use true/false. UI and command consumers share
`preferenceToggleValue`, so neither surface coerces or rewrites saved values.
The visual feature contributes `reducedColors` and `animationsOff`. Text size is
browser-local and does not belong to the preference protocol. Theme IDs are
bounded, nonempty identifier strings, independent of installed palettes; missing
palettes resolve to the consumer's dark base at paint time, without changing the
saved ID. System retains OS-mode base selection. The shipped contract uses
interface inheritance rather than library-internal module augmentation, which
JSR's publication graph does not support. The composition names owners only,
never individual keys or validators.

The layout preference owner exports immutable `SHELL_WIDTHS` data for each
column's minimum, maximum and default. Preference defaults/validation and UI
resize consumers share that policy; collapsed rail geometry is a UI concern.

The model preference owner contributes `models.recent` (max 10) and
`models.favourite` (max 50), both initially empty arrays of unique
`{ provider, model }` references. Runtime validation rejects malformed,
duplicate and oversized lists; these are ordinary host-sidecar preferences, with
no catalog-membership requirement. `registerModelPreferences` is also available
for smaller compositions. Exported `MAX_RECENT_MODELS` and
`MAX_FAVOURITE_MODELS` keep next-value helpers aligned with validation.

`ToolKinds` and `PartKinds` are also declaration-mergeable interfaces, mapping
typed OTK kind names to their wire shapes. `ToolCall` and `Part` derive from
these maps plus `ExternalCall` / `ExternalPart`. Harness/MCP/plugin names live
in the external variant's `name`, never in a typed OTK discriminant. External
tool input/metadata and part data are bounded JSON text previews (possibly
truncated and therefore not parseable), not unbounded native objects. The stock
adapter caps each preview at 64 KiB UTF-8; tool summary/output bounds are
retained.

Every tool inherits optional `ToolBase.output` for native result text. Absence
and an empty result remain distinct; typed structural results (diffs, todos and
questions) remain available alongside it. The native adapter retains bash's ANSI
cleanup and external tools' 64 KiB preview bound. `ToolBase.outputContent`
optionally carries a decoded `ToolResult`: file text with language/native line
range/total/ truncation, path lists with pagination metadata, grep matches
`{path,line,text}`, skill content with directory/files, or text. `output`
retains the complete native result for provenance and fallback when its format
is unknown. Model-facing native envelopes are not UI result contracts.

`CapabilityContracts` composes the operation contracts owned by the shared
features in `capabilities/`. `CapabilityName` derives from its keys and
`Capabilities` makes those implementations optional. Harness registry/require,
welcome advertisements, client `supports` and UI gates all use that contract. An
extension declares `interface CapabilityContracts { "feature.name": MyPort }`
inside `declare module "@otk/protocol"` beside its own implementation, and
imports that contract in its consumers. No central name list is edited. The
shipped composition uses interface inheritance for JSR compatibility, just like
preferences. Harness re-exports the operation types for compatibility.

The wire representation remains a list of strings. Typed producers and gates
reject undeclared names; receiving a newer server's unknown names neither
filters the advertisement nor fails the connection. A missing advertisement uses
the original feature-owned legacy contributions; explicit empty/subset lists
remain authoritative. New extensions are never implicitly available on legacy
servers.

The optional welcome `roster` names the default and declares each harness
instance separately. Every declaration uses the same feature-owned capability
names, without expressing readiness as support. A `harness.target` replacement
updates just that declaration; the top-level state and terminal status still
describe the default for older peers. `sidecar.instance` remains the OTK boot
identity, not a harness ID. The roster is authenticated; public health and page
bootstrap keep their existing default-harness identity. Old welcomes with no
roster retain the original omitted/empty capability distinction.

The optional `sessionActions` capability owns title and deletion mutations
through `rename(sessionID, title)` / `session.rename` and `remove(sessionID)` /
`session.delete`. It is explicitly advertised and never inferred from a legacy
welcome. Titles are trimmed and bounded to 1–200 characters by the feature's
server validator.

`SessionMetadata` is the live metadata write contract. Materialized `IndexEntry`
adds `SessionDigest` and an optional tombstone. `UsageSummary` categories are
independently nullable; reported zero is distinct from unknown. Digest patches
carry session scalars and only changed/removed turn keys. Global index frame
revisions fence duplicate/gapped frames; ordered accepted frames may carry
sequential parts under an equal session digest revision. Metadata writes and
digest writes have separate owners over the same identity. Optional `digests`
contributes owner-scoped priority hints, never a catalog filter or a legacy
capability promise.

Optional session `owner` is the admitting instance, stable independently of
which instance is placed at the session's directory now. Catalog watches, demand
and refresh may name the captured instance; catalog publications carry that
instance when needed to disambiguate equal directories. Model favorites continue
to be portable provider/model references, not scoped catalog entries.

`sessionActions.fork(sessionID, through?)` / `session.fork` creates a new
session through the supplied message (inclusive). Without a boundary it copies
the visible conversation, respecting a pending rollback.

`sessionActions.compact(sessionID, model)` / `session.compact` admits a summary
with an explicit next-prompt `ModelRef`; completion and `compact` request
failures use ordinary session events and error observations, not a long-running
RPC.

`restore` is a separately advertised capability: `restore(sessionID)` and
`session.restore` return the authoritative session after unreverting. Legacy
`revert` alone never implies Restore support. `RevertInfo` carries `boundaryID`,
the fixed native-ordered `messageIDs` resolved for that stage, and `files`.
Context records and replies belong to that identity set too. There is no prompt
count or capped preview inventory; later appends cannot join an existing record.
The metadata-only boundary `prompt: HistoryEntry` still supports draft recall.

The optional `history` capability includes exact selected-prompt
`entry(sessionID,
messageID, signal)` reads, exposed as `history.prompt`, as
well as recall and attachment reads. Browser branch preservation for Unrevert
after Send depends on this capability. Revert, Revert code and Restore remain
independent: without history they still proceed, and the rollback strip visibly
explains before Send that this server cannot keep the earlier branch. The client
derives absence from the capability advertisement, never from a failed read. A
declared history read or storage failure remains a real preservation failure,
not a lossy fallback.

The optional `models` capability supplies `listModels(sessionID)` and the
feature-owned `models.list { sessionID }` RPC. `ModelCatalog` contains only
connected providers' IDs/names and model IDs/names, variant names, status,
`free`, optional release date, optional reported `contextLimit` and optional
`cost` (input/output/cache read/cache write USD per million tokens); its
`defaultState` is `configured` only when an optional `default: ModelRef`
identifies the reported configured model in that catalog. Native credentials,
options, headers and environment data never belong in this contract. This new
capability is not inferred for legacy servers. `AgentOption` optionally carries
neutral `color: AgentColor`, configured `model: ModelRef` and `variant`;
`UserMessage` optionally carries the recorded `variant` alongside its `model`
for restoration.

`AgentColor` is a concrete hex colour or the semantic role `accent` /
`secondary`; consumers resolve roles in their own presentation system.
Transcripts use the same contract. A late `agent.colors` content operation
carries available name-to-colour metadata independently of essential message
delivery; the receiver decorates its existing transcript. A task's optional
`agent` contains only a reported identity; absence never implies a specific
backend agent. External output's truncation flag reports truncation only, not a
universal byte limit or source.

The transcript preference owner contributes `showCost` and
`collapseFileChanges`, both on by default, with shared Display toggles and
preference command metadata. Cost visibility does not alter stored usage or
token counts. File-change disclosure is presentation-only and does not change
tool results. The transcript `scrollbar` preference also defaults on; explicitly
saved false values still hide it. Defaults never rewrite saved choices.

`usage` is an optional capability, advertised only when implemented.
`usage.get {sessionID,turnID}` / `getUsage(sessionID,turnID,signal?)` returns
`TurnUsageDetail`: identity, digest revision, content checkpoint, nullable
`UsageSummary` and every charged call for that turn, independently of body pages
or rollback visibility. `AssistantMessage`, `UsageMessage`, `ModelUsage` and
`UsageTotal` retain nullable reported categories/costs; zero is never
substituted for unreported data. `UsageLedger` maintains subtract-old/add-new
turn/model aggregates and counted scalar extrema. `call(id)`, `turn(id)` and
mutation `{calls:{upsert,remove},turns}` change sets support keyed consumers
without snapshotting history. Its detached `snapshot()` remains an explicit
compatibility operation. No content parts, inputs or output enter the ledger.
Tool labels survive header-only replacement, and completed calls reject stale
unfinished headers. Missing capability never becomes a loaded-page usage
estimate.

File parts optionally carry their original `url` display source. Image renderers
can use that source for both a thumbnail and the original image; unavailable
sources remain absent rather than being inferred from backend filesystem paths.
History entries remain metadata-only and resolve upload bytes separately.

`ApprovalSnapshot` publishes view-scoped decisions and a server-generation
revision. Native allow and block do not enter OTK's pending inventory. For a
native ask, the server resolves the root session's explicit choice first, then
the asking session's own native project, then the default (ask).
`permission.auto` sets the root session choice (`true`, `false`, or `null` to
inherit); helpers do not get their own row. `permission.project.get` and
`permission.project.set` read and write OTK's policy for a captured native
project, without changing native configuration. `permission.activity` returns at
most 100 newest-first reply records with an exclusive earlier-page cursor.
Records distinguish manual/auto source, requested action/target, the deciding
automatic rule and started/confirmed/failed outcome. A rule is omitted when the
journal did not record one; a legacy owner is not a rule. These server-owned
contracts are independent of browser preferences and native permanent permission
grants. `canAutoApprove` defines root-only explicit policy eligibility; the
server applies it to authoritative backend session metadata, and clients reflect
it. Policy revisions are separate from `approval.activity` invalidations, which
name the affected stored session families without carrying transcript or journal
rows.

With multiple instances, pending request IDs on the wire are opaque handles
bound to the instance lifetime and the request kind. Reply, reject and cancel
echo the handle; they never resolve a native ID across backends. The existing ID
fields keep singleton frames and actions unchanged and avoid repeating owner
selectors on every client action. A form's optional `questionID` links its
deliberate compatibility projection without making the two reply handles
interchangeable. `forms.pending` remains one complete snapshot. Project approval
RPCs accept an optional `instance` selector; omission uses the default instance.

## Example

Within the OTK workspace, Deno resolves the package by its name:

```ts
import {
  checkClientFrameSize,
  type ClientFrame,
  PROTOCOL_VERSION,
} from "@otk/protocol";

const hello: ClientFrame = { t: "hello", protocol: PROTOCOL_VERSION };
const serialized = JSON.stringify(hello);
checkClientFrameSize(serialized);
console.log(serialized); // {"t":"hello","protocol":17}
```

Outside this workspace, map `@otk/protocol` to a local checkout's `mod.ts` in
your Deno imports. The package is prepared for publication, but has not been
published to JSR.

Run `deno task check` and `deno task test` in this directory. The workspace's
`deno task test:unit` includes these package tests alongside remaining app
tests.

License: LGPL-3.0-only; see [LICENSE](./LICENSE). Source files retain their SPDX
headers.

# Derived results

Digest totals, keyed turn usage and latest reported context carry `Derived<T>`.
Helper summaries carry `progress: Derived<HelperProgress>` through pages and
`task.progress` patches. A known result includes its value, finality and source
witness. Pending and unavailable results have no value. Null reporting
categories and reported zero remain distinct inside a known value.

Session/helper `state` describes refresh activity, not value validity. Consumers
read only the known branch; multipart transport, cached replay and worker
recovery do not revoke knowledge. Context includes the native call identity;
pre-contract cache rows retain a null identity rather than inventing one.
`decodeDerived` validates the neutral envelope while the caller decodes its own
value.
