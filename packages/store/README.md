# @otk/store

Seen/finish feature v2 preserves legacy observation clocks and adds separate
provider terminal watermarks. `Finishes.observe` records only a supplied proven
token; `Seen.acknowledge` advances only the displayed token for that user.
`tokens()` hydrates these watermarks. Missing/legacy acknowledgements are zero,
not an imported native viewed baseline. Both writes join `StoreWrite`; legacy
clock APIs remain separate and cannot publish supervision evidence.

Disk-backed SQLite storage for preferences, canonical frecency paths and inbox
metadata. Uses `node:sqlite` and `@std/path`; depends on no other OTK package.
Import only the public `@otk/store` entry. Applications supply their preference
schema, defaults, validator and error construction.

`Checkouts` / `checkoutsMigrations` retain learned native source, repository,
exact scope and checkout boundary in `otk.db`. Availability is stored separately
from membership; removing native inventory never deletes history or changes user
inactivity policy. A source replacement cannot borrow another source's
boundaries. This is durable identity metadata, not rebuildable digest data.
Feature v2 separately persists active sources and positive complete scope-owner
sets. `authority()` returns no positive observation for an upgraded v1 store.
`save(records, authority?)` commits changed history and changed complete scope
sets with active source selection atomically; it never deletes affiliation
history or backfills authority from availability.

```ts
import {
  Frecency,
  frecencyMigrations,
  OtkDb,
  Prefs,
  prefsMigrations,
} from "@otk/store";

const defaults = { compact: false };
const db = new OtkDb("./state", [prefsMigrations, frecencyMigrations], {
  busyms: 5000,
});
try {
  const prefs = new Prefs(db, {
    defaults,
    validate: (key, value): key is "compact" =>
      key === "compact" && typeof value === "boolean",
    invalid: () => new Error("Invalid preference"),
  });
  const stop = prefs.listen((value) => console.log(value));
  prefs.set("compact", true);
  console.log(prefs.get());
  stop();
  const files = new Frecency(db, {
    maxLength: 4096,
    invalid: () => new Error("Invalid path"),
  });
  files.bump("/project", "README.md");
  console.log(files.list("/project"));
} finally {
  db.close();
}
```

`OtkDb(statePath, migrations, {busyms, observerError?})` creates a private state
directory and opens `otk.db` with WAL and the caller's nonnegative safe-integer
busy timeout in milliseconds. There is no library timeout default. An empty
state path is rejected before filesystem access; configuration must resolve its
default sentinel before constructing storage. Explicit relative directories
remain supported. The caller composes feature contributions as
`FeatureMigrations` objects: a stable `feature` name plus its own `migrations`
list of `{ version, sql }`. Names are 1–120 ASCII identifier characters
(letters, digits, underscore, dot, colon, hyphen), starting with a letter or
digit. Versions are contiguous within each feature, starting at 1; feature order
is unrestricted. The runner never imports features. A frecency-only consumer
supplies `[frecencyMigrations]`, without prefs.

The `otk_migrations` table records each applied `(feature, version)`. Each
feature's pending upgrades and their records commit together in an immediate
transaction; SQL failure rolls back that feature and closes the connection.
Earlier committed features remain applied for retry. Already-applied SQL (text
or a packaged file URL) is not read or replayed. Invalid contribution lists and
unknown/noncontiguous applied versions of selected features are rejected before
any pending SQL. Unselected features and their records remain untouched, so a
smaller composition can reopen the database safely.

On first open without the tracking table, a frozen compatibility bridge maps
legacy `PRAGMA user_version` 1 to prefs v1, or 2 to prefs v1 + frecency v1,
without reading or replaying that SQL. Version 0 is a fresh database; all other
legacy versions fail clearly. The mapping and tracking-table creation commit
atomically, including records for legacy features not selected by this caller.
Afterward `user_version` is ignored and never advanced. The bridge is historical
compatibility, not a list to extend for new features: each new feature owns its
upgrades, selected only by application composition. Prefs and frecency both
start at v1, with SQL files in their own feature-named directories.

`Prefs<P>` merges validated persisted JSON into a fresh copy of supplied
defaults. It rejects invalid writes before persistence or notification, then
notifies listeners synchronously with a detached validated full snapshot for
each listener. Stored unknown/invalid values are ignored on reads; malformed
JSON retains the original parse-error behavior. `listen` returns an unsubscribe
callback.

`Frecency` resolves project/path keys exactly as the app did, rejects empty,
NUL-containing or over-`maxLength` keys before writing, increments scores, and
retains at most `FRECENCY_RETENTION` entries globally. Lists and pruning share
deterministic last-use/row-identity ordering. Decay/ranking are consumer
concerns. `validateKey(value,{maxLength,blank,invalid})` is the shared
validation mechanism; metadata keys retain their independently named
`MAX_METADATA_KEY` policy.

Inbox features independently export `Projects` / `projectsMigrations`, `Tasks` /
`tasksMigrations`, `Seen` / `seenMigrations`, `Finishes` / `finishesMigrations`
and `ProjectTemplates` / `projectTemplatesMigrations`. Each owns its schema
starting at version 1. They store metadata only, never transcripts. Projects and
seen marks take a user key; tasks, finishes and path templates are
server-scoped. Project discovery preserves first-appearance order, including
directories not explicitly added. Inactive marks freeze visit clocks; clearing a
mark excludes the paused interval. Task membership is ordered and exclusive per
session; replacement and creation with initial sessions are atomic. Closing a
task keeps its anchors, order and identity, and advances its close revision.
Reopening checks that revision and keeps the first reopening member. Task schema
v3 leaves every existing row open. `Tasks.addSession` appends only a missing
member and `Tasks.removeSession` deletes only that task/member pair, each in an
immediate transaction against current membership. Repeats preserve ordering;
another task's exclusive membership is never stolen or removed. `Tasks.sessions`
remains an intentional complete replacement, not an add/remove helper. Clocks
can be injected for deterministic consumers. Feature listeners run after
committed writes. All store features share one post-commit dispatcher: an
observer failure is reported without rejecting the committed mutation or
skipping other listeners. `OtkDb` accepts `observerError(error)` alongside its
required `busyms` for injected diagnostics; the default logs the original
failure. If the reporter itself throws, a fallback diagnostic retains both
failures. Payloads are detached for each observer and from the mutation's
returned value. Composite preference defaults are detached on every read.

`OtkDb.transaction(run)` returns a synchronous callback's result after commit or
rolls back and rethrows its failure. SQLite can automatically roll back after
FULL or I/O errors; cleanup first checks `isTransaction` and preserves that
primary cause. A genuinely failed rollback retains both causes. Nested
transactions reject at BEGIN without retiring the caller's transaction.
Migrations and metadata features share this primitive; notifications run only
after commit.

All owned SQLite connections classify storage failures at execution, preparation
and iterator stepping, retaining database/operation identity and the native
cause in `StorageFailure`. `StorageAvailability` aggregates these failures in
memory, with a shared `processStorage` default and an injectable owner for
alternate compositions. Reads do not clear it. `probe()` commits one bounded
random-page update per failed connection; recovery is published only after all
affected owners prove a successful commit. Connections register and release
their own probes. The observation-gap identity survives recovery. Core owns the
retry lifetime and presentation; storage imports no protocol or UI policy. Owned
files explicitly select `mmap_size=0` without changing WAL mode. Each isolate
reports the effective mmap size and SQLite version once through the optional
`diagnostic(message)` callback. Application and worker composition route it
through the core diagnostics owner on stderr, never protocol stdout. This does
not disable SQLite's native WAL-index mapping or contain a fatal native signal;
durable installations still require process supervision.

### Returning freed space

Deleting rows leaves free pages in the file. Every new store file is created
with `auto_vacuum=INCREMENTAL`, so those pages can go back to the filesystem. A
commit through `transaction` or `write` arms one timer on the same connection.
Each step releases at most `RECLAIM_PAGES` pages, and steps run 100 ms apart
until `RECLAIM_RESERVE_PAGES` free pages are left for new rows. An open
transaction or another writer's lock postpones a step without waiting for it.
Failures are reported once to `observerError` and retried with a growing delay.
The checkpoint worker then shortens the file.
`reclaim: { pages, reservePages, intervalMs }` overrides the limits.

SQLite fixes this format when it writes the first page. A file created earlier
keeps `auto_vacuum=NONE`: it reuses its free pages but never shrinks. The
[offline compaction](../../tools/migrations/README.md#compact-a-database)
converts it. `openExclusiveDatabase(path)` gives such offline work sole use of
an existing file and folds the write-ahead log in. With such a log, as every OTK
uses it, it fails while any other connection is open. In a file without one an
idle connection goes unnoticed, so stop every other user first.
`createOfflineDatabase(path, format)` makes the new file in the current format.

### Composable writes and request receipts

`CatalogSnapshots` and `catalogSnapshotsMigrations` add the optional
`catalog_snapshots` feature. It replaces only the complete models or agents
payload for one `(instance, directory, kind)` at a time. The upgrade does not
read or rewrite pre-existing data; payload encoding belongs to composition.

`OtkDb.write(tx => result)` opens one synchronous immediate transaction. An
opaque `StoreWrite` is valid only for that callback and connection. Pass it as
the final argument to task, project, preference, seen, frecency, template and
permission mutations to join the transaction. `db.write(run, tx)` explicitly
joins a scope; omitting it starts a new transaction, so accidental nesting still
rejects. Foreign, fabricated and expired scopes reject. Promise-returning write
callbacks roll back. Finish asynchronous validation before entering a write
scope.

`db.afterCommit(tx, publish)` queues post-commit delivery. Feature notifications
capture detached payloads at the mutation boundary, remain invisible until the
outer commit, and disappear on rollback. Observer failures do not turn a
committed write into a failure. Standalone feature writes retain
immediate-after-commit notifications.

Compose `requestsMigrations` to add the independent `requests` feature to
`otk.db`, and construct `new Requests(db)`. `window(now, durationMs)` issues a
server-owned admission window. `admit(record, tx?)` returns the existing receipt
or inserts one queued receipt under `(principal, client_id, intent_key)`,
comparing window, method, execution and fingerprint on duplicates. The
fingerprint is a caller-supplied SHA-256 equality check, not request content.
Admission and `transition(key, expectedSeq, patch, tx?)` serialize through
SQLite; transitions increment the sequence by one using compare-and-swap and
preserve admission facts, terminal outcomes and committed dispatch fences.

Inside one `write`, apply the feature effect and transition its receipt to
success with the original result's explicit metadata encoding. A crash before
commit retains neither; a crash after commit retains both. Rehydrate that
original receipt on retry instead of applying the mutation again. A newer edit
or deletion does not change the retained original result or authorize recreating
its resource.

`inFlight(afterKey, limit)` keyset-pages active receipts. `sweep(now, limit)`
deletes at most `limit` expired terminal/released receipts and at most `limit`
expired unreferenced windows; its return value counts deleted receipts. Pending
and reconciling work never expires. Known receipts remain attachable after
window expiry, but an unknown/pruned intent requires a live issued window. The
caller sets retention to at least the window expiry plus its configured
retention period.

Receipts accept only the declared scalar columns. They contain no input/body,
credentials, messages, attachments or raw exceptions. `receipt_kind` plus
`receipt_json` are **feature-encoded metadata**, never a generic RPC-result
cache; storage validates scalar/JSON structure and the application owns the
allowlisted shape. Read/body results remain volatile. Storage imports no
protocol, core or provider implementation.

`Projects.policies()` and `Seen.all()` supply batched metadata projections.
Project listeners carry `{user, upsert, remove}` and task listeners carry
`{upsert, remove}`, containing detached committed records. Template listeners
carry `{templates}`. Multiple writes in one `StoreWrite` coalesce each key to
its final value before a single publication; rollback emits nothing and
unchanged member/order/template/policy edits emit no delta. Seen/finish
listeners carry the committed identity and clock, allowing observers to update
those projections without reading a baseline per session. `Finishes.record`
returns its `UPSERT ... RETURNING` clock. `Projects.reactivate` applies activity
reactivation without a preliminary SELECT while retaining post-commit
notification.

Task feature v2 adds `(directory,position,id)` indexing.
`Tasks.list(directory?)`, `get(id)` and `getMany(ids)` use two set queries,
including ordered memberships and empty tasks; an empty batch executes no SQL.
`owner`/`owners` are narrow membership reads. `removeSessions(ids, tx?)` removes
intentional grouping only, returning affected tasks in one batch; provider
deletion never uses it. `Projects.materialize(user, tx?)` creates discovered
user rows in one ordered statement at identity/discovery boundaries. Call it
when selecting a new user; `list`, `get` and `find` are now read-only.
`Seen.mark` and `Finishes.record` return their persisted monotone clock without
a follow-up SELECT and both join explicit write scopes.

`sessionReferenceMigrations` contributes only the neutral
`session_reference_upgrades` marker schema. Applications own any data
transformation through an injected codec and `OtkDb.transaction`; the store and
its SQL migration runner have no native identity knowledge.

`SessionOwners` and `sessionOwnersMigrations` persist the first owner and its
observation clock per session. An application can claim linked identities as a
unit. A claim never overwrites another owner or refreshes the first-seen clock.
The additive schema does not infer ownership from older application records.

Use Deno read/write permissions for the state directory and packaged SQL.

`SavedBranches` and `savedBranchesMigrations` retain earlier conversation copies
and their drafts in `otk.db`, not in the derived digest database. The server
supplies authenticated principal and browser-profile scope. A complete manifest
publishes after bounded chunks commit; reads of provisional copies are not
available through the public archive API. Explicit deletion retires an identity
before reclaiming its chunks. Legacy receipts distinguish staged, published and
retired imports, so retrying an old import cannot resurrect its deleted copy.
User-state backups include these archives.

## Derived digest storage

`DigestDb(path, contributions, { busyms })` opens the independent private
`digest.db` file. Compose `digestMigrations` and any provider's structural
migration contribution explicitly. The same connection/migration/transaction
mechanics serve both files, with independently supplied busy policies. The
timeout is installed before WAL selection. Derived connections enable foreign
keys and use feature-local migration versions, never a new legacy `user_version`
mapping.

`DigestStore` exposes scalar `catalog`, `summary`, `turn`, `turns`, `commit`,
`markDeleted`, `resurrect` and `transaction` operations. `DigestCommit`
atomically writes session/turn summaries and bookkeeping; a caller's outer
transaction may also cover provider-private baselines. Fields mirror the SQL
columns, with `null` for unreported values. Invalid negative/non-finite/unsafe
counters reject before commit. The API writes only its fixed column allowlists.
It has no protocol/native dependency and stores no transcript, part JSON or tool
payload. Applications adapt scalar records to their protocol at composition.
Start a turn scan with an empty cursor; pass `digestTurnCursor(lastRow)` for the
next page. The cursor includes both turn and session identity, so equal native
turn IDs across sessions/providers cannot be skipped or repeated.

Digest feature v2 adds `digest_helpers`. `helpers(ids)` returns allowlisted
scalar readiness, revision, count, label and clocks; optional
`DigestCommit.helpers` upsert/removal joins the same transaction as session,
turn and provider-private changes. Fresh installs and v1 upgrades use the same
feature runner. Migration or write failure rolls back instead of deleting either
database. No message bodies, tool arguments or output are stored.

`PermissionStore` / `permissionMigrations` independently contribute explicit
session enablement and the permission reply journal. The application supplies
request JSON; storage imports no protocol. Intents commit before remote I/O, and
later outcome updates distinguish confirmation, failure and an interrupted
unconfirmed attempt. `list(sessions,before,limit)` takes an explicit positive
lookahead bound; the application supplies `ACTIVITY_PAGE_SIZE + 1` and owns
cursor page policy. Journal intents and their indexed family membership commit
together, so old helper activity remains visible after its live index entry
expires. Confirmed request identity is indexed for duplicate-send suppression;
no transcript is stored. `permission_activity.rule` is nullable in SQL: NULL
means no deciding rule was recorded, including for every row predating
permissions v3. The list reader omits `rule` for those rows without inferring a
decision from the legacy owner or writing any backfill. Listeners distinguish
actual policy changes from journal changes. Journal notifications carry their
persisted family IDs, including for outcome updates; unrelated families need no
refresh. Repeating an unchanged policy emits nothing. Permissions v4 scopes
project policy by `(instance, native project ID)`. It assigns each v3 project
choice once to `host`, without rewriting session choices, activity or
activity-family links.

License: LGPL-3.0-only. Validate with `deno task test:unit` and
`deno task test:arch` from the workspace, or `deno task test` in this package.
