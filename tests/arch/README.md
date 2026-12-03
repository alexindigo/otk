# Kit dependency architecture

Overlay registrations provide content only: DialogHost supplies the native
Dialog, and only overlay specialisations import the internal Surface boundary.
Takeover is the composer-replacement Surface specialisation; its boundary is
checked alongside dialogs, popovers, menus and toasts. Negative fixtures reject
native-dialog/popover bypasses, duplicate card paint, fieldset or legend cards
and positioned overlay content, following registered components and anchored
content dependencies. Overlay placement, resizers and the toast stack remain
outside content. Selection has no exception: its shared binding owns the state
class and ARIA attributes, and its pointer and inset underline are
always-present in-flow pseudo-elements. Architecture negatives reject
hand-written state, attribute-driven paint and positioned selection decoration
across all UI consumers. Every CSS variable must resolve to a theme slot or a
declared structural/component token. Browser checks measure the Display title in
Dark/Linen/Stone, every registered dialog and menu's padded flow, one heading
per dialog, native dismissal, focus return and existing actions.

Context-menu targets use the shared contextTarget binding; only ContextMenu owns
a contextmenu listener, installed in capture at the shell root. Architecture
negatives reject per-element listeners and target data attributes. Client units
observe available command contributions, captured args, bounded nested grouping,
destructive ordering and invocation-time availability. Trusted browser tests
exercise point bounds, keyboard navigation/focus return, native passthrough,
clipboard effects, native text-field pointer/keyboard passthrough, built-in
semantic targets and independent feature contributions through the public
entries. Client tests distinguish no-target app fallback from target groups,
including unavailable targets. Browser checks cover pointer-container versus
keyboard-item focus and compact shared row geometry across context, project and
folded-session menus. Rect anchors belong to Popover alongside the panel; point
and focused-element anchors share native CSS placement/flipping with triggers.
Browser checks cover non-overlap at all four element-rect corners, body focus
with an unrelated selection, live contribution release, callback-ref
composition, Tab focus return, menu-internal right click, pointer cancellation
and host/owner teardown. Transcript views declare shared
prompt/reply/code/diff/tool targets and keyed state ports; one feature owner
contributes their commands. Browser tests grow the real transcript from1 to40
messages with a constant context-command count and invoke an independently
contributed reply action with captured identity. Task choices share one
stable-keyed task.add command; tests choose the second destination and inspect
saved membership. Project dots and context targets use one CommandMenu
projection and failure path; row feedback geometry stays below the action line
and inside the row. Source-copy checks cover empty tool output, multi-path
patches and the particular diff hunk under the pointer.

Feature-target browser checks exercise session tabs/chips/rows, captured title
copy, task promotion/membership/rename/close and the project row's shared active
toggle. Content checks read the actual clipboard for prompt, grouped reply,
code, diff and contributed tool sources and observe disclosure changes. Stock
backend checks target a background session's approval policy without changing
the viewed session, and open the existing reply usage ledger from its menu.

Area context targets use the same declaration binding, with a generic `area`
marker interpreted by the client resolver. Consumer checks observe two inner
groups followed by the area's actions, and app actions only without an inner
target. Empty projects/panel/transcript/composer space, nested project/message
targets and Dark/Linen menu bounds are exercised with trusted right clicks. Area
actions share the existing visible controls' command owners; browser
observations include persisted layout patches, inactive-row disclosure, actual
search focus/filtering, session creation/task membership, picker/editor opening,
native attachment picking and resulting attachment chips. Activity has no
session search action; the generic panel host imports no concrete view.
Session-context transition checks omit Open across current transcript, message,
tab, breadcrumb and row targets, retain background and cross-server Open, and
omit task-opening no-ops for an already-grouped current session. Browser
observations follow background navigation and persisted task membership; stale
projected items cannot execute after that transition.

Shared focus paint admits only semantic controls and explicitly marked visible
content; landmarks, dock sections, scroll regions, tab panels and native overlay
containers have no ring. Negative fixtures reject universal/layout selectors and
replacing content opt-in with bare tabindex; dock landmarks cannot become Tab
stops. Real-browser question/permission transitions assert visible-control
focus, and composer focus is painted on its rounded border, never the inner
textarea.

ListPicker content follows the same recursive Surface/normal-flow checks. Its
architecture gate requires Popover, shared selection and SelectionContent, and
rejects networking, persistence and parent-DOM reach-through. Prompt consumes
generic footer/projection contributions and forwards one captured selection to
normal and feature submit paths. The selection binding also owns independent
highlight classes; browser picker tests measure footer centrelines and selected
pointer geometry, including while another row is highlighted. The composer
client owner holds resource lifecycles, connection generations, cycles and
serialized preference intents. Negatives reject those implementations and
model-key decoding in UI adapters. Browser checks cover lazy closed DOM,
mode-aware shell output, post-readiness snapshots, repeated arrows, leading-edge
anchoring, label/icon centrelines and the action's inclusion in the selected
row. The session supplies one framework-free model-catalog owner to both the
composer and context meter; consumers borrow its loading/error/last-good state
and in-flight work. Browser tests count one catalog watch and frecency load per
accepted directory/connection generation, with no per-session discovery reads,
and preserve the composer loading/error/retry outcomes.

Task tabs use one horizontal scroll lane, with equal widths down to 90px and
available-only edge triangles. Breadcrumbs retain their measured overflow owner.
Tab action and overflow menus remain absent; task handlers and scoped commands
remain independent of presentation. Project rows reserve visit time and their
menu trigger in a shared flowing trailing cell. Negative fixtures reject tab
menus and positioning or offsets in row content; overlay content has no
project-menu exception. Browser tests measure stable row/cell geometry on
hover/focus and keyboard menu access. Task outcome tests use the public client
owners while the tab menu is absent; package-local units cover the UI handlers
and their captured project ownership. Those browser drivers return to the UI
when replacement tab-menu wiring is specified.

The visual-system check enforces token-only font selection, minimum 12px text
and the 4px spacing grid across reusable UI styles and application chrome.
Negative fixtures reject direct font selection, undersized text and off-grid
spacing. Theme and contrast tests own palette data and the complete surface
matrix (including alpha compositing, all three themes, hover and selection);
browser tests own constructed lights and accessibility presentation. Lamp paint,
including unlit, belongs only to StatusLight, never theme slots.
Continuous-motion owners are declared once in `visual_test.ts`: StatusLight and
ResponseProgress. Only those owners may loop; each is checked against the real
shared OS reduced-motion and Animations off rules, including universal element
and pseudo-element suppression with `!important`. Negative fixtures remove each
suppression path and still reject arbitrary infinite animations outside owners.
ResponseProgress's browser test additionally observes static replacement text
for both accessibility settings, including preference restoration after reload.
Selection's shared pointer/underline CSS contract has unit coverage and
real-browser geometry coverage in full and reduced colours. Selected/current
chrome controls must declare the shared orientation primitive; negative fixtures
reject a selected button that bypasses it. Browser geometry checks span the
actual rendered orientations. Static checks accept literal attributes, literal
JSX expressions and simple-predicate ternaries only when both complete branches
are literal `vertical`/`horizontal` values. Unproven expressions, arbitrary
variables, invalid/missing branches, fallbacks and function-valued expressions
fail closed; fixtures exercise accepted and rejected forms. Shared `selection()`
still exclusively owns selected state and ARIA. Geometry checks span
Dark/Linen/Stone, full/rail, right-open/closed and reduced colours; the two
shell corner toggles retain their bounds and remain hit-testable.
Title/navigation assertions follow the selected breadcrumb; full connection
status assertions follow Settings, which owns that diagnostic presentation.

Both column resizers use the shared immutable pointer-delta gesture owner,
independent of border width or the separator's grab point. Negative fixtures
reject parent-edge coordinate calculations; browser tests observe exact drag
distance, persisted width and reload for both columns.

The shell check enforces implementation-free open dialog/panel/takeover
registries, common typed session ports and absence of per-feature prompt inputs
or shell-built registered dialogs/docks. Negative fixtures reject those boundary
violations. Per-server inbox, approval and tab caches, project projections and
layout/preference RPCs belong to the single client server-resources owner;
negative fixtures reject them in Shell and retain the tab readiness contract at
its new owner. Session target transactions and family lookups likewise have a
single client owner, with a plain typed UI ports binding. Negatives reject
duplicated transactions, inline ports, transport-private capability reads and
RPC/cache implementation in the binding.

Browser/client native admissions (`session.prompt`, `session.shell`,
`session.command`) must execute inside an inline callback of the shared session
submission port. The parsed shell policy follows lexical port aliases, imported
PromptRegistry/PromptContext/SessionPorts contracts and the actual client
submission factory. It rejects homonymous/local submit functions, shadowed or
reassigned ports, eager callback invocation and detached nested callbacks. New
production modules are covered by the recursive source inventory; negative
mutants also remove each shipped path's boundary. Inline callbacks are
deliberate: unproven helpers or escaped callbacks fail closed rather than
receiving admission authority by their name. This is a static ownership check,
alongside the A6 browser/runtime promotion and bookkeeping tests.

Guarded routing, creation, input release and seen bookkeeping belong to the
client navigation/guard owners. Negative fixtures reject browser policy, RPCs,
caches and route/creation transactions in Shell, duplicate client constructors,
and policy implementations in UI modules. The Solid shell binding contains
construction and split reactive compute/apply effects only.

Web's App is public-entry composition only; notification and command checks
follow their new reusable owners. Inbox/browser tests observe the new column and
centre navigation rather than the retired application sidebar. The right-panel
host cannot import or select concrete views or call their RPCs; negative
fixtures enforce that boundary. Registered views own their adapters. Shell
feature availability reads reactive advertised sidecar state, never the
transport's private `supports` query. Negative fixtures reject that bypass;
order-controlled browser tests hold welcome until the direct-route consumer is
mounted and observe permission, question and prompt availability after release
and reload. Existing reconnect coverage preserves unsent attention input.
Session hierarchy/grouping/search remains in the framework-free client owner,
with negative fixtures rejecting duplicate UI or application projections.
Browser drafts likewise belong to client; negative fixtures reject duplicate UI
draft models and concrete attention/tool dispatch in the shared takeover/frame
hosts. Question selections follow the same orientation contract as chrome.
Work-log groups derive from feature-contributed part presentation; negative
fixtures reject concrete tool/reasoning selection in the message or grouping
hosts. Tool owners contribute their summary and initial expansion alongside
their renderer. Browser tests prove the same renderers, draft/late-upload
ownership and backend attention outcomes through the new composer area. Tool
path labels belong to `ToolPath` and the common lexical presenter. The path
architecture check rejects raw path fields/aliases, duplicate path paint,
feature-owned path-list formatting and missing directory inputs in tool/diff
composition. Negative fixtures cover each bypass; browser checks compare header,
body, loaded instruction, working directory and diff paths, including outside
targets and reload. File/grep content stays unchanged inside decoded results
through the shared output owner. The result architecture gate rejects repeated
body operation summaries, per-row count inflection, native-envelope parsing in
the UI and concrete tool dispatch in the shared output renderer. Native format
and fallback tests belong to the adapter; browser tests observe code
highlighting, native gutters, projected match paths and envelope-free bodies
across reload.

Layout controls emit independent field patches, never whole-layout copies from
broadcast-backed props. Negative fixtures reject those stale replacements; the
shell routes intents through the synchronous persisted-state layout RPC owner.
Browser tests hold all gestures in one turn and observe saved fields, rendered
collapse states and restored width after reload. Integration tests cover
separate connections, authoritative broadcasts, invalid-patch atomicity and
restart.

The layout scanner compares lexical bindings for the injected registry/store,
the saved getter and the handler's patch; nested or conditional-only returns
cannot substitute for the handler's direct return. Shared lexical provenance
declares rest shadows, treats defaults as uncertain and resolves computed
pattern keys after mutation indexing. Initializers cannot authorize an earlier
lexical use. These are conservative source-local checks, not interprocedural
execution or general control-flow proofs; diagnostic names do not establish
identity.

`deno task test:arch` checks the exact seven workspace libraries against the
kit-repackaging dependency table. It also checks root application/core/web/test
consumers for private paths into extracted packages and retired protocol,
harness, store and sidecar application paths. Package metadata must expose only
`mod.ts`; import maps cannot bypass workspace resolution. Protocol production
code cannot acquire external dependencies. Client production code depends only
on protocol, with no Solid imports or legacy networking/reducer escapes; the
standalone consumer imports only `@otk/client`. Solid state storage lives in the
UI library's thin bindings over that client.

The checks cover static imports, type imports, re-exports, side-effect imports
and literal dynamic imports. Uncheckable computed or escaped dependencies are
rejected in package production source. Negative fixtures exercise forbidden
edges and public-entry bypasses, rather than relying only on the current tree
being valid.

Inbox roll-up, visit/ageing and task/phantom/preview projections belong to the
framework-free client owner. Negative fixtures reject duplicate project/tab
model definitions in UI/application source and Solid imports into the models.
Reported context usage and server/project-scoped task mutation ports have the
same ownership; the tab component consumes these public projections and injected
actions rather than calling RPC itself. The ordinary dependency scan applies to
new store/core/client feature files; their standalone public entries remain the
only cross-package boundary.

Tab promotion accepts identity/title/directory metadata rather than requiring a
replicated index row. The shell injects current-input and authoritative-session
ports at the client tab owner; negative fixtures reject status-row-dependent
promotion and a shell binding without those readiness ports. Owner units hold
input delivery deterministically; browser coverage holds real index frames until
the provider reply reaches the transcript, then replays them without loss.

RPC names must derive from the declaration-mergeable protocol `RpcMethods`
interface. Negative fixtures reject closed aliases and extra literal method
names; core RPC tests compile and exercise an external feature contract through
server registration, direct calls and invocation-time selected calls.

Tool and part contracts derive from declaration-mergeable `ToolKinds` and
`PartKinds` interfaces plus separately discriminated external variants. Negative
fixtures reject closed unions, extra union members and closed registry aliases.
Renderer tests exercise feature-owned contracts and name collisions between
typed OTK kinds and external tools/parts; independent browser consumers verify
external rendering and unknown fallbacks.

Preferences compose an open protocol interface from their feature-owned shared
contracts in `packages/protocol/preferences/`. The policy registry imports no
owners; shipped composition selects registration functions, not individual keys.
Defaults and validation derive from contributions. Display menu and commands
consume the same display metadata. Negative fixtures reject central key/default
lists, key-specific registry dispatch, duplicated menu/command lists and closed
theme identities. Contribution tests observe command-driven persistence,
validation and notifications; browser tests observe unknown-theme base paint.

Capability names derive only from protocol's open `CapabilityContracts`, which
composes feature-owned operation contracts. Harness implementations are its
partial map, with no second name list. Negative fixtures reject closed/local
aliases, concrete composition keys, bare string capability surfaces and central
literal lists. A feature-owned extension reaches the real wire and client; typed
consumers reject spelling mistakes and newer wire names remain tolerated.

Native endpoints/schema belong to `@otk/harness-opencode-v1`. Message collection
storage is separate from the session metadata index: connector/core index fields
cannot create a second `Map<string, IndexEntry>`. Core extends the public
`SessionIndex` owner and injects it through the sink; a native test changes the
core's metadata and observes the connector's directory/status consumers using
it. `index-reduction_test.ts` enforces the shared client keyed-index owner as
the only interpreter of wire index operations. Negatives cover direct/computed
op arrays, destructured aliases, reflection and kind switches; content
operations and frame producers remain distinct. Notifications and detail
invalidation consume reduced metadata, while server eviction cleanup observes
its index owner rather than decode transport. Message collection endpoints
belong only to its bounded `Messages` reader; negative fixtures reject bypasses
from adapter, sessions, tasks, revert, directory and new native modules.
Point-message reads remain available for requested content. SQL task projections
and API fallback pages are reduced to summary metadata rather than retained
transcripts. Store production code cannot depend on another OTK package; app
preference policy and error types are injected. Its connection and migration
runner cannot import feature modules. Negative fixtures exercise that separation
alongside registry-to-feature checks. Database upgrades compose feature-owned
lists whose versions start independently at 1, tracked by `(feature, version)`.
The runner cannot own concrete feature names or a global numbered list; SQL
numbering is scoped to feature directories. Only the frozen legacy bridge can
read `user_version`, mapping exactly the old 0/1/2 states; no production code
advances it. Negative fixtures reject global version use, old migration IDs and
flat runner inputs. Store tests observe fresh subsets, independent upgrades and
preserved data from real legacy SQLite schemas. OTK's root application/core
composes backend, feature registrations and assets; it is not a separate
sidecar/server/app library. Core RPC registry machinery is implementation-free.
HTTP routes remain reflective application files. Package imports cannot escape
into core or root bootstrap. UI part/tool dispatch uses consumer-selected
registries, whose machinery imports no features. Package tests may use test
dependencies, while cross-package imports still use public names. App-level test
support may use native endpoints for stock-server proofs.

The final composition check covers root server and browser entries, shared
production composition in fixtures, retirement of old extraction directories and
the duplicate subprocess launcher, and the application-owned reflective
catch-all. Both shipped and standalone browser consumers must resolve bare kit
names to the packages' declared public entries, rather than private bundler
seams. Negative fixtures retain checks for all retired paths and forbidden
app/server/sidecar package assumptions.

`transcript_test.ts` keeps browser body acquisition at the canonical transcript
resource and resource construction at its shared collection. Negative fixtures
reject page reads in the selected facade or a UI cache. Scope/attention/cooling
tests exercise reduced metadata, bounded queue admission, body release and
framework publication; real-native browser cases observe warm reuse, draft
survival, cold unsubscribe and hydration before navigation.

Transcript negatives also reject eager ToolFrame/WorkLog children and duplicated
viewport math. The shared measured window is the only UI consumer of
`createWindow`; folded bodies enter through lazy factories. Browser checks use
actual native clipboard contents, offscreen Timeline focus, disclosure teardown,
large diff row bounds and viewport-relative anchor geometry.

`viewport-position_test.ts` requires exactly one UI `scrollTop` application
site, inside the root position owner. Negative fixtures reject direct/computed
writes, reflective/object-assignment writes, and implicit scrolling in
transcript/window consumers. Native and browser geometry cases separately prove
bottom source plus footer visibility, one-pixel anchored prepends and measured
Timeline focus.

### Work presentation ownership (wl-6)

The UI convention suite checks W1-W4 against production source and aliased
reject fixtures. Only the shell constructs the Work choice store/model (W1);
views bind projected timing, run and footer facts (W2). Work tool menu targets
carry the resolved placement, and the retired transcript Work fold must not
return (W3). Work uses CSS sizing tokens and the existing SVG artwork scale, not
new fixed dimensions or text-width ports (W4).

## State ownership

`state-lint.ts` is shared by the G0 architecture tier and the offline
staged-tree hook. It walks production JS/TS in `packages/ui` and `web/src`,
including plain feature helpers and their direct re-exports. Tests, declaration
files and generated/vendor artifacts are not view consumers. The checked-in
`mode` is `report` for rollout: findings are not exemptions or a saved baseline.
Parse and inventory failures and
S8/S9/S11/S12/S13/S14/S15/S16/S17/S18/S19/S20/S21 findings are errors in both
modes.

The seven checks cover copied domain state, raw evidence, event-driven mutation,
duplicated semantic derivation, unmanaged layout, unmanaged browser lifetimes,
and imperative notices. Local interaction state and pure visual projections are
valid. A method name, type assertion or dead arm is not proof of ownership. An
allowed browser capability is constrained to its file, named effect and
operation, with cleanup evidence for lifetime effects. D54 native-dialog checks
still belong to the existing browser graph, including client dependencies. These
checks cannot establish dynamic equivalence or prove an owner's verdict is
correct. Add paired fixtures for each protected sink and owner port.

S8 protects the notification boundary: operation reports and exception copy do
not flow into JSX, attributes or DOM writes. Publish at the operation owner and
use the shell's one toast host; native records, input validation and neutral
availability remain separate. A type cast or a `placement` prop does not confer
ownership. Provider list, sign-in and account error fields retain operation
provenance even when forwarded as generic feedback through local selectors. The
provider Retry control keeps ActionButton's default operation reporting; it
cannot install an `onFeedback` override. The staged-tree fixture exercises both
accepted and rejected bytes.

S9 (`no-hand-rolled-disclosure`) reserves the fold trigger, box glyph and
expansion markup for `Disclosure`, and native popup settlement for `Popover`.
Fold consumers bind kind and identity at the client registry; panes and
terminals read their existing owners and forward intent. The scanner follows
local aliases, spreads, handlers and re-exports to the rendered sink. It rejects
a reversible local write driving the same region even without ARIA. Tab and
scrollbar relationships and the search combobox's bound Popover publication are
not alternative fold triggers. The stage fixture covers bad bytes in a new and a
renamed file and confirms clean staged bytes are used despite unstaged edits.

S11 (`no-editable-placeholder-content`, D85) keeps placeholder markup and
authored hint text out of `contenteditable` subtrees, including non-editable
descendants. Use the shared `EditorPlaceholder` sibling projection of the editor
owner's empty fact and provide the textbox's accessible hint as
`aria-describedby`. Native fields use their built-in `placeholder` attribute
without copying the hint into `value` or children.

S12 (`no-split-collection-summary`, D85) checks paired collection props,
count/badge siblings and row-bearing publications in the UI, client, protocol
and core. Derive the summary from the same rows or borrow both from one
published snapshot. A full count can accompany its paged rows in that snapshot;
another selector, query or scope is not the same snapshot. This lexical check
follows immutable aliases and local accessors. The fixtures include the old
Discovered tab's independent directory count and empty session membership.

S16 (`resource-admission-needs-value`) blocks in both modes. Directory and
standalone catalog producers must use tagged state, not independent availability
flags. Composer picker and command sinks consume admitted choices, not a header,
capability flag or raw cached rows. The reject fixtures cover both producer
paths and an aliased picker bypass. Runtime tests cover scoped replacement and
actual first paint.

S13 (`no-unbound-visual`) blocks in both modes. Reachability rails, connection
lamps, the Work extent, composer links and boundary detail affordances need
their publication on every rendered branch. The reachability inset must directly
contain its fact-bound rail: an optional child cannot justify a painted wrapper.
Mount the inset with the reachability fact, not with optional slots for every
kind. A literal paint state, cast or `idle` fallback is not a fact. Keep paired
fixtures for a guarded fact and its missing-input mutant; the staged check also
exercises import aliases. The takeover arrival rail and its shared header
require the published attention request. The sweep tracks request identity; its
colour and the resting line reuse existing theme tokens by request kind, not
work state. The rail does not change the session lamp's entity state.

Pending exceptions (no file or component ignore):

- 2.197 `paneHeroRestField2197`: `PaneHero.tsx` / `PaneHero`,
  `<DotSignal moving={props.signal === "loading"} field />`.
- 2.198 `workTimeBar2198`: `WorkRunList.tsx` / `WorkRow`,
  `<WorkTimeBar extent={timing()?.extent} />`.

S14 (`stable-interaction-row-slots`, D85) blocks in both modes. The composer
mounts its fitted settings/tools subgrid and trailing Steer and Send wrappers
unconditionally. The scanner checks the JSX and actual styles, including
conditional selectors, against their explicit one-row placement. The shared
OverflowRow must fit the first two tracks as a single line. Conditional content
inside a reservation is allowed; replacing or hiding the slot is not. The
composer takeover header also reserves its destination and live-work tracks in
one row. Its pane-width rules may give live work more room or drop the
decorative connector, but neither track can disappear or wrap.

S15 (`owned-help-admission`, D85) blocks in both modes. The sole native Popover
opening edge synchronously calls the layer owner before it can paint. Only
TooltipHost mounts manual action help; previews remain ordinary Popover
consumers. Native surface ownership is also checked by S9. Browser contracts
verify actual layer order and the restoration of help on fresh intent.

S22 (`shared-horizontal-selection-paint`, D85) blocks component CSS that paints
selected, pressed or on states outside the shared selection primitive. Existing
vertical composites retain their distinct row/icon paint.

S19 (`bind-owner-verdict`, D85) blocks in both modes. Task chrome binds each
crumb title, lamp and dependency menu to the owner's verdict for that row. The
Steer slot binds visibility, availability and copy from one session delivery
verdict. Session diagnostics and neutral retry readouts bind their
owner-assigned placements; views do not classify event provenance or deduplicate
operation failures.

S20 (`status-copy-has-subject`, D85) blocks in both modes. Readiness publishes
its own subject and copy. Do not case-convert or strip tokens from action labels
in status or help sinks. Explicit text, the choice value, and the live shortcut
binding have separate roles.

See [Developer testing](../../docs/testing.md#install-the-state-ownership-hook)
for the repo-local installer and report command.

S21 (`no-silent-action-refusal`, D85/D97) blocks in both modes. At the shell's
session and server release boundary, refusals must go through the owner's
visible feedback or forward an already reported release result. Browser tests
separately prove the local effect, the visible reason and retained input.

### Transcript boundaries

B1: Producer `layout: "boundary"` facts are classified only by the client owner.
B2: Boundary consumers render the public phase, not their own native
classifications. B3: Boundaries and rails use in-flow alignment; only the rail
light translates. B4: Dotted-trail masks belong to `DotRail.css`.
