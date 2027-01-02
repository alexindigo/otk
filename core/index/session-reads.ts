// SPDX-License-Identifier: LGPL-3.0-only
import {
  type HarnessCore,
  HarnessError,
  isSessionNotFound,
  type SessionIdentity,
  type SessionListResult,
} from "@otk/harness";
import type {
  DirectoryVerdict,
  SessionDirectory,
  SessionDirectoryKey,
} from "@otk/store";
import {
  type MessagePage,
  OperationFailure,
  requestFingerprint,
  SESSION_LIST_SIZE,
  type SessionListInput,
  sessionListKey,
  sessionMissingReason,
} from "@otk/protocol";
import {
  type InstanceRegistry,
  type InstanceRuntime,
  resolveSessionOwner,
} from "../instances.ts";
import {
  assertPublicationActive,
  assertSessionAllowed,
  assertSessionClaimed,
  type OwnershipMap,
  type SessionAdmission,
} from "./ownership.ts";
import {
  NativeReadinessPending,
  requireInstanceReadable,
  unavailableSessionOwner,
  withHarnessFailure,
} from "../requests/harness-failure.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import { reportedReads } from "../reports/reads.ts";
import {
  qualifyEvents,
  qualifyPage,
  qualifySession,
} from "./session-history.ts";

type Source = {
  core: HarnessCore;
  admission?: SessionAdmission;
  readonly historyPending?: boolean;
  readonly providerGeneration?: string;
};
function readSource<T>(source: Source, run: () => Promise<T>): Promise<T> {
  return withHarnessFailure(source.admission?.instanceID, run);
}
function owned<T extends { id: string; parentID?: string }>(
  row: T,
  admission?: SessionAdmission,
): T {
  if (!admission) return row;
  const placement = admission.placement?.(row.id) ??
    (row.parentID ? admission.placement?.(row.parentID) : undefined);
  return {
    ...row,
    owner: admission.instanceID,
    ...(placement
      ? { ownerKind: placement.kind, ownerSource: placement.source }
      : {}),
  };
}
type SortKey = Pick<SessionListResult["items"][number], "id" | "timeUpdated">;
type Position = {
  /** Omitted is the first page; null is an exhausted stream. */
  before?: string | null;
  generation?: string;
};
type Continuation = { scope: string; last: SortKey; positions: Position[] };

function order(a: SortKey, b: SortKey): number {
  return b.timeUpdated - a.timeUpdated ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

function missingSession(cause: string): never {
  const error = new HarnessError(
    "session",
    "That session is no longer available.",
  );
  error.cause = new Error(cause);
  throw error;
}

function unconfirmedSession(): OperationFailure {
  return new OperationFailure("unavailable", "session.unconfirmed", undefined);
}

/** Whether a failure is a provider sign-in refusal. */
export function isProviderAuthFailure(error: unknown): boolean {
  return error instanceof OperationFailure && error.code === "provider-auth";
}

/** Instance-level auth or unavailability errors do not invalidate sibling sources. */
export function isUnavailableListFailure(error: unknown): boolean {
  if (error instanceof OperationFailure) {
    return error.code === "provider-auth" ||
      error.code === "instance.unavailable" || error.outcome === "unavailable";
  }
  if (error instanceof HarnessError) {
    return error.code === "unavailable";
  }
  return false;
}

/** Session reads bound to one routed target, through the Directory. */
export type GuardedReads =
  & Pick<HarnessCore, "getSession" | "listMessages" | "identities">
  & Partial<Pick<HarnessCore, "snapshotMessages">>;
type SubscriptionOwner =
  & Pick<
    HarnessCore,
    "subscriptions" | "resumeTranscript"
  >
  & { readonly instanceID?: string };

/** The Session Directory's refusal: the session was deleted, or native said
 * it does not exist. Terminal for the read; nothing retries it. The verdict's
 * generation is the revision a notice dismissal is stored against. */
export function sessionMissing(verdict?: DirectoryVerdict): ExecutionFailure {
  return new ExecutionFailure({
    code: "session.missing",
    retry: "none",
    facts: {
      reason: sessionMissingReason(1),
      outcome: "rejected",
      ...(verdict ? { revision: String(verdict.generation) } : {}),
      ...(verdict?.acknowledged ? { acknowledged: true as const } : {}),
    },
  });
}

/** Bounded session acquisition and the one guard for session reads (plan
 * decision 3): no read for a session the Session Directory has closed, and
 * an unowned session is proven by one batched identity probe first. */
export class SessionReads {
  // Volatile scalar continuations; native cursors are opaque and can be long.
  // Keep the aggregate token fixed-size regardless of directory or owner count.
  #continuations = new Map<string, Continuation>();
  #probes = new Map<
    HarnessCore,
    { ids: Set<string>; found: Promise<Set<string>> }
  >();
  #reportedListFailures = new Set<string>();

  constructor(
    readonly standalone: () => Source,
    readonly instances?: InstanceRegistry,
    readonly ownership?: OwnershipMap,
    readonly directory?: SessionDirectory,
    readonly diagnostic?: (
      level: "info" | "warn" | "error",
      message: string,
    ) => void,
  ) {}

  #listFailureKey(source: Source, error: unknown): string {
    const id = source.admission?.instanceID ?? "standalone";
    const code = error instanceof OperationFailure ||
        error instanceof HarnessError
      ? error.code
      : "unavailable";
    return `${id}:${code}`;
  }

  #recordListFailure(source: Source, error: unknown): void {
    const key = this.#listFailureKey(source, error);
    if (this.#reportedListFailures.has(key)) return;
    this.#reportedListFailures.add(key);
    const id = source.admission?.instanceID ?? "standalone";
    const detail = error instanceof OperationFailure
      ? error.facts?.reason ?? error.code
      : error instanceof Error
      ? error.message
      : String(error);
    this.diagnostic?.(
      "warn",
      `Session list source ${id} unavailable: ${detail}`,
    );
  }

  #clearListFailure(source: Source): void {
    const prefix = `${source.admission?.instanceID ?? "standalone"}:`;
    for (const key of this.#reportedListFailures) {
      if (key.startsWith(prefix)) this.#reportedListFailures.delete(key);
    }
  }

  #recordMissing(
    source: Source,
    key: SessionDirectoryKey,
    generation: string | undefined,
    proof: "native" | "inventory",
  ): DirectoryVerdict {
    if (
      generation !== source.providerGeneration || !source.admission?.active() ||
      !source.admission.allows(key.sessionID) ||
      proof === "inventory" && source.historyPending
    ) {
      throw unconfirmedSession();
    }
    this.directory!.missing(key);
    return this.directory!.verdict(key);
  }

  #identityAbsence(source: Source): "native" | "inventory" {
    return source.core.completeIdentityLookup ? "native" : "inventory";
  }

  #key(source: Source, id: string): SessionDirectoryKey | undefined {
    return this.directory && source.admission
      ? { instanceID: source.admission.instanceID, sessionID: id }
      : undefined;
  }

  /** Refuse a closed session; prove an unowned one before reading it. */
  async #admit(
    source: Source,
    id: string,
    signal?: AbortSignal,
  ): Promise<SessionDirectoryKey | undefined> {
    signal?.throwIfAborted();
    const key = this.#key(source, id);
    if (!key) return;
    const verdict = this.directory!.verdict(key);
    if (verdict.state !== "live") throw sessionMissing(verdict);
    if (source.admission!.owns(id)) return key;
    const generation = source.providerGeneration;
    if (!(await this.#probe(source, id))) {
      signal?.throwIfAborted();
      throw sessionMissing(
        await this.#recordMissing(
          source,
          key,
          generation,
          this.#identityAbsence(source),
        ),
      );
    }
    signal?.throwIfAborted();
    return key;
  }

  /** One identity probe per source for every session waiting in this turn. */
  #probe(source: Source, id: string): Promise<boolean> {
    let batch = this.#probes.get(source.core);
    if (!batch) {
      const ids = new Set<string>();
      const found = Promise.resolve().then(async () => {
        this.#probes.delete(source.core);
        const rows = await readSource(
          source,
          () => source.core.identities([...ids]),
        );
        const proven = new Set<string>();
        for (const row of rows) {
          if (!ids.has(row.id)) continue;
          await this.#accept(source, row.id, row);
          proven.add(row.id);
        }
        return proven;
      });
      this.#probes.set(source.core, batch = { ids, found });
    }
    batch.ids.add(id);
    return batch.found.then((proven) => proven.has(id));
  }

  /** A session read through the Directory: native's missing verdict closes
   * the session, so no later read reaches native for it. */
  async #guarded<T>(
    source: Source,
    id: string,
    read: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const key = await this.#admit(source, id, signal);
    const generation = source.providerGeneration;
    try {
      return await read();
    } catch (cause) {
      if (key && isSessionNotFound(cause)) {
        signal?.throwIfAborted();
        throw sessionMissing(
          await this.#recordMissing(source, key, generation, "native"),
        );
      }
      throw cause;
    }
  }

  /** The same guard for reads bound to an already routed target (effects
   * and their preconditions keep their own owner choice). */
  for(
    target: {
      harness: { core: HarnessCore };
      sessionAdmission?: SessionAdmission;
      readonly historyPending?: boolean;
      readonly providerGeneration?: string;
    },
  ): GuardedReads {
    const source: Source = {
      core: target.harness.core,
      admission: target.sessionAdmission,
      get historyPending() {
        return target.historyPending;
      },
      get providerGeneration() {
        return target.providerGeneration;
      },
    };
    const { core } = source;
    const instanceID = source.admission?.instanceID;
    return {
      getSession: (id, signal, purpose) =>
        this.#guarded(
          source,
          id,
          async () =>
            qualifySession(
              instanceID,
              await core.getSession(id, signal, purpose),
            ),
          signal,
        ),
      listMessages: (id, opts, signal) => {
        const publish = opts.publish;
        const projected = publish && instanceID
          ? {
            ...opts,
            publish: (page: MessagePage) =>
              publish(qualifyPage(instanceID, page)),
          }
          : opts;
        return this.#guarded(
          source,
          id,
          async () =>
            qualifyPage(
              instanceID,
              await core.listMessages(id, projected, signal),
            ),
          signal,
        );
      },
      ...(core.snapshotMessages
        ? {
          snapshotMessages: (id, opts, signal) =>
            this.#guarded(
              source,
              id,
              async () =>
                qualifyPage(
                  instanceID,
                  await core.snapshotMessages!(id, opts, signal),
                ),
              signal,
            ),
        }
        : {}),
      identities: async (ids, signal, priority, purpose) => {
        const open = ids.filter((id) => {
          const key = this.#key(source, id);
          return !key || this.directory!.verdict(key).state === "live";
        });
        if (!open.length) return [];
        const generation = source.providerGeneration;
        const rows = await core.identities(open, signal, priority, purpose);
        const proven = new Set(rows.map((row) => row.id));
        for (const id of open) {
          const key = this.#key(source, id);
          if (!key) continue;
          signal?.throwIfAborted();
          if (proven.has(id)) await this.#found(source, id);
          else if (!source.historyPending || core.completeIdentityLookup) {
            await this.#recordMissing(
              source,
              key,
              generation,
              this.#identityAbsence(source),
            );
          }
        }
        return rows;
      },
    };
  }

  /** Positive native evidence reopens a session native had called missing. */
  #found(source: Source, id: string): void {
    const key = this.#key(source, id);
    if (!key || !source.admission?.active()) return;
    this.directory!.found(key);
  }

  #source(instance: InstanceRuntime): Source {
    return {
      core: instance.harness.core,
      admission: this.ownership!.scope(instance.publication()),
      get historyPending() {
        return instance.historyPending;
      },
      get providerGeneration() {
        return instance.providerGeneration;
      },
    };
  }

  #resolve(id: string): Source | undefined {
    if (!this.instances) {
      const source = this.standalone();
      if (source.admission) assertSessionAllowed(source.admission, id);
      return source;
    }
    // Legacy singleton reads may precede the first inventory publication after
    // restart. The read itself must prove the identity before claiming it.
    const resolved = resolveSessionOwner(
      this.instances,
      this.ownership!,
      id,
    );
    if (resolved.kind === "unknown") return;
    if (resolved.kind === "unavailable") {
      throw unavailableSessionOwner(resolved.owner, resolved.instance, id);
    }
    requireInstanceReadable(resolved.instance, id);
    return this.#source(resolved.instance);
  }

  #require(id: string): Source {
    const source = this.#resolve(id);
    if (source) return source;
    if (
      [...this.instances!.values()].some((instance) =>
        instance.publication().active() && instance.historyPending
      )
    ) throw unconfirmedSession();
    return missingSession(`No owner has admitted session ${id}`);
  }

  /** Counts never discover identities. They bind only to admitted owners. */
  subscribedOwner(id: string): SubscriptionOwner | undefined {
    const owner = this.ownership?.get(id);
    const runtime = owner === undefined
      ? undefined
      : this.instances?.get(owner);
    const source = !this.instances
      ? this.standalone()
      : runtime?.publication().active()
      ? this.#source(runtime)
      : undefined;
    if (!source?.admission) return source?.core;
    const { core, admission: { instanceID } } = source;
    return {
      instanceID,
      subscriptions: (id, count, resumed) =>
        core.subscriptions(id, count, resumed),
      ...(core.resumeTranscript && {
        resumeTranscript(id, position) {
          const delta = core.resumeTranscript!(id, position);
          return delta && {
            ...delta,
            events: qualifyEvents(instanceID, delta.events),
          };
        },
      }),
    };
  }

  #accept(
    source: Source,
    id: string,
    row: Pick<SessionIdentity, "id" | "parentID">,
  ): void {
    if (id !== row.id) {
      throw new Error(`Session read returned ${row.id} for ${id}`);
    }
    if (source.admission) {
      assertSessionClaimed(source.admission, row.id, row.parentID);
    }
  }

  identities: HarnessCore["identities"] = async (
    ids,
    signal,
    priority,
    purpose,
  ) => {
    signal?.throwIfAborted();
    const batches = new Map<
      HarnessCore,
      { source: Source; keys: Set<string> }
    >();
    let hasReadableOwner = false;
    let firstUnavailable: unknown;
    for (const id of ids) {
      let source: Source | undefined;
      try {
        source = this.#resolve(id);
      } catch (error) {
        if (!(error instanceof OperationFailure)) throw error;
        firstUnavailable ??= error;
        continue;
      }
      if (!source) continue;
      hasReadableOwner = true;
      const key = this.#key(source, id);
      // A closed session is answered from the Directory, not from native.
      if (key && this.directory!.verdict(key).state !== "live") continue;
      let batch = batches.get(source.core);
      if (!batch) batches.set(source.core, batch = { source, keys: new Set() });
      batch.keys.add(id);
    }
    if (!hasReadableOwner && firstUnavailable) throw firstUnavailable;
    const parts = await Promise.all(
      [...batches.values()].map(async ({ source, keys }) => ({
        source,
        keys,
        generation: source.providerGeneration,
        rows: await readSource(
          source,
          () => source.core.identities([...keys], signal, priority, purpose),
        ),
      })),
    );
    signal?.throwIfAborted();
    const result = new Map<string, SessionIdentity>();
    for (const { source, keys, generation, rows } of parts) {
      for (const row of rows) {
        if (!keys.has(row.id)) continue;
        await this.#accept(source, row.id, row);
        await this.#found(source, row.id);
        result.set(row.id, row);
      }
      for (const id of keys) {
        signal?.throwIfAborted();
        const key = result.has(id) ? undefined : this.#key(source, id);
        if (
          key && (!source.historyPending || source.core.completeIdentityLookup)
        ) {
          await this.#recordMissing(
            source,
            key,
            generation,
            this.#identityAbsence(source),
          );
        }
      }
    }
    return [...new Set(ids)].flatMap((id) =>
      result.has(id) ? [result.get(id)!] : []
    );
  };

  getSession: HarnessCore["getSession"] = async (id, signal, purpose) => {
    signal?.throwIfAborted();
    const source = this.#require(id);
    const row = await this.#guarded(source, id, () =>
      readSource(
        source,
        () => source.core.getSession(id, signal, purpose),
      ), signal);
    signal?.throwIfAborted();
    await this.#accept(source, id, row);
    signal?.throwIfAborted();
    return qualifySession(
      source.admission?.instanceID,
      owned(row, source.admission),
    );
  };

  listMessages: HarnessCore["listMessages"] = async (id, opts, signal) => {
    signal?.throwIfAborted();
    const source = this.#require(id);
    const accept = async (
      page: Awaited<ReturnType<HarnessCore["listMessages"]>>,
    ) => {
      signal?.throwIfAborted();
      if (page.sessionID !== id) {
        throw new Error(`Transcript returned ${page.sessionID} for ${id}`);
      }
      await this.#accept(source, id, page.session);
      signal?.throwIfAborted();
      const qualified = qualifyPage(source.admission?.instanceID, page);
      return source.admission
        ? {
          ...qualified,
          session: owned(qualified.session, source.admission),
        }
        : qualified;
    };
    let publishing: Promise<void> | undefined;
    function queuePage(
      page: Awaited<ReturnType<HarnessCore["listMessages"]>>,
    ): void {
      async function publishProvenPage() {
        opts.publish!(await accept(page));
      }
      publishing = publishing
        ? publishing.then(publishProvenPage)
        : publishProvenPage();
      void publishing.catch(() => {});
    }
    try {
      const page = await this.#guarded(
        source,
        id,
        () =>
          readSource(source, () =>
            source.core.listMessages(id, {
              ...opts,
              ...(opts.publish ? { publish: queuePage } : {}),
            }, signal)),
        signal,
      );
      await publishing;
      return await accept(page);
    } catch (error) {
      await publishing?.catch(() => {});
      throw error;
    }
  };

  snapshotMessages: NonNullable<HarnessCore["snapshotMessages"]> = async (
    id,
    opts,
    signal,
  ) => {
    signal?.throwIfAborted();
    const source = this.#require(id);
    if (!source.core.snapshotMessages) {
      throw new HarnessError("unsupported", "Retained history is unavailable");
    }
    const page = await this.#guarded(source, id, () =>
      readSource(
        source,
        () => source.core.snapshotMessages!(id, opts, signal),
      ), signal);
    signal?.throwIfAborted();
    if (page.sessionID !== id) {
      throw new Error(`History returned ${page.sessionID} for ${id}`);
    }
    const qualified = qualifyPage(source.admission?.instanceID, page);
    if (opts.scope?.bodyOnly) return qualified;
    await this.#accept(source, id, page.session);
    signal?.throwIfAborted();
    return source.admission
      ? {
        ...qualified,
        session: owned(qualified.session, source.admission),
      }
      : qualified;
  };

  listSessions: HarnessCore["listSessions"] = (input, signal) =>
    this.list(input).read(signal);

  /** A startup preview is a bounded read of the existing owner, never native I/O. */
  async retainedList(
    input: SessionListInput,
    signal: AbortSignal,
  ): Promise<SessionListResult | undefined> {
    const instances = this.instances;
    if (!instances || input.before) return;
    const primary = instances.default;
    if (!primary.initialInventoryPending) return;
    const resolved = typeof input.parentID === "string"
      ? resolveSessionOwner(instances, this.ownership!, input.parentID)
      : undefined;
    const sources = resolved
      ? resolved.kind === "instance" ? [resolved.instance] : []
      : [...instances.values()];
    if (!sources.length) return;
    // Catch-up is not a prerequisite for a bounded native page. The retained
    // reply belongs only to bootstrap, before native can answer the scope.
    function needsPreview() {
      if (!primary.initialInventoryPending) return false;
      const serving = sources.filter((owner) => owner.serving);
      return !serving.length || serving.some((owner) => !owner.nativeReady);
    }
    if (!needsPreview()) return;
    const pages = await Promise.all(sources.map(async (owner) => {
      const { admission } = this.#source(owner);
      const items = await owner.digest?.bridge.retainedList(input, signal) ??
        [];
      if (!admission?.active()) return [];
      const accepted = [];
      for (const item of items) {
        signal.throwIfAborted();
        if (admission.claim(item.id, item.parentID)) {
          accepted.push(owned(item, admission));
        }
      }
      return accepted;
    }));
    signal.throwIfAborted();
    // Readiness or the final refresh can race the retained lookup.
    if (!needsPreview()) return;
    return {
      items: pages.flat().sort(order).slice(0, input.limit ?? 20),
      older: null,
      generation: "pending",
    };
  }

  list(input: SessionListInput): {
    key: string;
    read(signal?: AbortSignal): Promise<SessionListResult>;
  } {
    const parent = input.parentID;
    const readableSources = (): Source[] => {
      if (!this.instances) return [this.standalone()];
      const resolved = typeof parent === "string"
        ? resolveSessionOwner(this.instances, this.ownership!, parent)
        : undefined;
      const instances = resolved
        ? resolved.kind === "instance" ? [resolved.instance] : []
        : [...this.instances.values()];
      return instances.filter((instance) => instance.readable)
        .map((instance) => this.#source(instance));
    };
    const sourceScope = (sources: Source[]): string => {
      sources.sort((a, b) =>
        (a.admission?.instanceID ?? "").localeCompare(
          b.admission?.instanceID ?? "",
        )
      );
      return JSON.stringify([
        sessionListKey({ ...input, before: undefined }),
        sources.map(({ admission }) => [
          admission?.instanceID,
          admission?.generation,
        ]),
      ]);
    };
    // Exact directory inventory may not be resident, especially after restart.
    // Ask each active source for bounded evidence; never start a source here.
    let key = JSON.stringify([
      sourceScope(readableSources()),
      input.before ?? null,
    ]);
    const read = async (
      source: Source,
      before: string | undefined,
      signal?: AbortSignal,
    ): Promise<
      SessionListResult & {
        sortKeys: Map<string, SortKey>;
      }
    > => {
      const listing = () =>
        readSource(
          source,
          () => source.core.listSessions({ ...input, before }, signal),
        );
      const page = typeof parent === "string"
        ? await this.#guarded(source, parent, listing)
        : await listing();
      signal?.throwIfAborted();
      const reports = reportedReads(source.core);
      if (!source.admission) {
        const sortKeys = new Map<string, SortKey>(
          page.items.map((row) => [
            row.id,
            { id: row.id, timeUpdated: row.timeUpdated },
          ]),
        );
        return {
          ...page,
          items: reports ? reports.mergeListed(page.items) : page.items,
          sortKeys,
        };
      }
      assertPublicationActive(source.admission);
      const items = [];
      for (const row of page.items) {
        signal?.throwIfAborted();
        if (typeof parent === "string" && row.parentID !== parent) continue;
        if (source.admission.claim(row.id, row.parentID)) {
          items.push(row);
        }
      }
      for (const row of items) await this.#found(source, row.id);
      const sortKeys = new Map<string, SortKey>(
        items.map((row) => [
          row.id,
          { id: row.id, timeUpdated: row.timeUpdated },
        ]),
      );
      return {
        ...page,
        items: (reports?.mergeListed(items) ?? items).map((row) =>
          owned(row, source.admission)
        ),
        sortKeys,
      };
    };
    return {
      get key() {
        return key;
      },
      read: async (signal) => {
        signal?.throwIfAborted();
        const sources = typeof parent === "string"
          ? [this.#require(parent)]
          : readableSources();
        if (!sources.length) {
          const instances = [...(this.instances?.values() ?? [])];
          const attaching = instances.filter((instance) =>
            !instance.nativeUnavailable()
          );
          if (attaching.length === 1) requireInstanceReadable(attaching[0]);
          if (attaching.length > 1) {
            throw new NativeReadinessPending(
              attaching.map((instance) => instance.descriptor.id),
            );
          }
          const terminal = instances.map((instance) =>
            instance.nativeUnavailable()
          )
            .find((failure) => failure !== undefined);
          if (terminal) throw terminal;
          missingSession(`No active session source for ${input.directory}`);
        }
        const readScope = sourceScope(sources);
        key = JSON.stringify([readScope, input.before ?? null]);
        const aggregate = sources.length > 1;
        const combined = input.before?.startsWith("owners:");
        if (input.before && aggregate !== combined) this.#cursorChanged();
        if (!aggregate) {
          try {
            const { sortKeys: _sortKeys, ...page } = await read(
              sources[0],
              input.before,
              signal,
            );
            this.#clearListFailure(sources[0]);
            return page;
          } catch (error) {
            if (
              !signal?.aborted && typeof parent !== "string" &&
              isProviderAuthFailure(error)
            ) {
              this.#recordListFailure(sources[0], error);
              return { items: [], older: null, generation: "provider-auth" };
            }
            throw error;
          }
        }
        return await this.#merged(input, readScope, sources, read, signal);
      },
    };
  }

  #cursorChanged(): never {
    throw new OperationFailure(
      "rejected",
      "native.rejected",
      new HarnessError(
        "params",
        "Session list cursor no longer matches this source generation",
      ),
    );
  }

  async #merged(
    input: SessionListInput,
    scope: string,
    sources: Source[],
    read: (
      source: Source,
      before?: string,
      signal?: AbortSignal,
    ) => Promise<SessionListResult & { sortKeys: Map<string, SortKey> }>,
    signal?: AbortSignal,
  ): Promise<SessionListResult> {
    const prior = input.before
      ? this.#continuations.get(input.before)
      : undefined;
    if (input.before && prior?.scope !== scope) this.#cursorChanged();
    const shards = sources.map((source, index) => ({
      source,
      position: { ...prior?.positions[index] } as Position,
      next: null as string | null,
      items: [] as { row: SessionListResult["items"][number]; key: SortKey }[],
      visited: new Set<string>(),
      failed: undefined as unknown,
    }));
    const fill = async (shard: typeof shards[number]) => {
      while (!shard.items.length && shard.position.before !== null) {
        const { before, generation } = shard.position;
        let page: SessionListResult & { sortKeys: Map<string, SortKey> };
        try {
          page = await read(shard.source, before, signal);
          this.#clearListFailure(shard.source);
        } catch (error) {
          if (signal?.aborted || !isUnavailableListFailure(error)) throw error;
          shard.failed = error;
          shard.position.before = null;
          shard.next = null;
          this.#recordListFailure(shard.source, error);
          break;
        }
        if (generation !== undefined && generation !== page.generation) {
          this.#cursorChanged();
        }
        shard.position.generation = page.generation;
        if (
          page.older !== null &&
          (page.older === before || shard.visited.has(page.older))
        ) {
          throw new Error(
            `Session list cursor did not advance for ${shard.source.admission?.instanceID}`,
          );
        }
        if (before !== undefined) shard.visited.add(before);
        shard.items = page.items.map((row) => ({
          row,
          key: page.sortKeys.get(row.id) ??
            { id: row.id, timeUpdated: row.timeUpdated },
        })).filter(({ key }) => !prior || order(key, prior.last) > 0).sort(
          (a, b) => order(a.key, b.key),
        );
        shard.next = page.older;
        if (!shard.items.length) shard.position.before = shard.next;
      }
    };
    await Promise.all(shards.map(fill));
    if (shards.every((shard) => shard.failed !== undefined)) {
      if (shards.every((shard) => isProviderAuthFailure(shard.failed))) {
        return {
          items: [],
          older: null,
          generation: JSON.stringify(
            shards.map(({ position }) => position.generation),
          ),
        };
      }
      throw shards[0].failed;
    }
    const items: SessionListResult["items"] = [];
    let lastKey: SortKey | undefined;
    const limit = input.limit ?? SESSION_LIST_SIZE;
    while (items.length < limit) {
      const shard = shards.filter(({ items }) =>
        items.length
      ).sort((a, b) => order(a.items[0].key, b.items[0].key))[0];
      if (!shard) {
        break;
      }
      const next = shard.items.shift()!;
      items.push(next.row);
      lastKey = next.key;
      if (!shard.items.length) {
        shard.position.before = shard.next;
        if (items.length < limit) {
          await fill(shard);
        }
      }
    }
    const positions = shards.map(({ position }) => position);
    let older = null;
    if (lastKey && positions.some(({ before }) => before !== null)) {
      // A partial shard is read again from its opaque cursor. The global key
      // skips already emitted rows without relying on a mutable shard offset.
      const state = {
        scope,
        last: lastKey,
        positions,
      };
      older = `owners:${await requestFingerprint(JSON.stringify(state))}`;
      this.#continuations.set(older, state);
    }
    return {
      items,
      older,
      generation: JSON.stringify(positions.map(({ generation }) => generation)),
    };
  }
}
