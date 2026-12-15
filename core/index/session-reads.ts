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
  resolveSessionInstance,
} from "../instances.ts";
import {
  foreignSession,
  type OwnershipMap,
  type SessionAdmission,
} from "./ownership.ts";
import { withHarnessFailure } from "../requests/harness-failure.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import { reportedReads } from "../reports/reads.ts";

type Source = { core: HarnessCore; admission?: SessionAdmission };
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

/** Session reads bound to one routed target, through the Directory. */
export type GuardedReads =
  & Pick<HarnessCore, "getSession" | "listMessages" | "identities">
  & Partial<Pick<HarnessCore, "snapshotMessages">>;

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

  constructor(
    readonly standalone: () => Source,
    readonly instances?: InstanceRegistry,
    readonly ownership?: OwnershipMap,
    readonly directory?: SessionDirectory,
  ) {}

  #key(source: Source, id: string): SessionDirectoryKey | undefined {
    return this.directory && source.admission
      ? { instanceID: source.admission.instanceID, sessionID: id }
      : undefined;
  }

  /** Refuse a closed session; prove an unowned one before reading it. */
  async #admit(
    source: Source,
    id: string,
  ): Promise<SessionDirectoryKey | undefined> {
    const key = this.#key(source, id);
    if (!key) return;
    const verdict = this.directory!.verdict(key);
    if (verdict.state !== "live") throw sessionMissing(verdict);
    if (source.admission!.owns(id)) return key;
    if (!(await this.#probe(source, id))) {
      this.directory!.missing(key);
      throw sessionMissing(this.directory!.verdict(key));
    }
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
          this.#accept(source, row.id, row);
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
  ): Promise<T> {
    const key = await this.#admit(source, id);
    try {
      return await read();
    } catch (cause) {
      if (key && isSessionNotFound(cause)) {
        this.directory!.missing(key);
        throw sessionMissing(this.directory!.verdict(key));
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
    },
  ): GuardedReads {
    const source: Source = {
      core: target.harness.core,
      admission: target.sessionAdmission,
    };
    const { core } = source;
    return {
      getSession: (id, signal, purpose) =>
        this.#guarded(source, id, () => core.getSession(id, signal, purpose)),
      listMessages: (id, opts, signal) =>
        this.#guarded(source, id, () => core.listMessages(id, opts, signal)),
      ...(core.snapshotMessages
        ? {
          snapshotMessages: (id, opts, signal) =>
            this.#guarded(
              source,
              id,
              () => core.snapshotMessages!(id, opts, signal),
            ),
        }
        : {}),
      identities: async (ids, signal) => {
        const open = ids.filter((id) => {
          const key = this.#key(source, id);
          return !key || this.directory!.verdict(key).state === "live";
        });
        if (!open.length) return [];
        const rows = await core.identities(open, signal);
        const proven = new Set(rows.map((row) => row.id));
        for (const id of open) {
          const key = this.#key(source, id);
          if (!key) continue;
          if (proven.has(id)) this.directory!.found(key);
          else this.directory!.missing(key);
        }
        return rows;
      },
    };
  }

  /** Positive native evidence reopens a session native had called missing. */
  #found(source: Source, id: string): void {
    const key = this.#key(source, id);
    if (key) this.directory!.found(key);
  }

  #source(instance: InstanceRuntime): Source {
    return {
      core: instance.harness.core,
      admission: this.ownership!.scope(instance.publication()),
    };
  }

  #resolve(id: string): Source | undefined {
    if (!this.instances) {
      const source = this.standalone();
      if (source.admission && !source.admission.allows(id)) foreignSession();
      return source;
    }
    // Legacy singleton reads may precede the first inventory publication after
    // restart. The read itself must prove the identity before claiming it.
    const instance = resolveSessionInstance(
      this.instances,
      this.ownership!,
      id,
    );
    return instance && this.#source(instance);
  }

  #require(id: string): Source {
    return this.#resolve(id) ??
      missingSession(`No owner has admitted session ${id}`);
  }

  /** Counts never discover identities. They bind only to admitted owners. */
  subscribedOwner(id: string): HarnessCore | undefined {
    if (!this.instances) return this.standalone().core;
    const owner = this.ownership!.get(id);
    const runtime = owner === undefined ? undefined : this.instances.get(owner);
    return runtime?.publication().active() ? runtime.harness.core : undefined;
  }

  #accept(
    source: Source,
    id: string,
    row: Pick<SessionIdentity, "id" | "parentID">,
  ): void {
    if (id !== row.id) {
      throw new Error(`Session read returned ${row.id} for ${id}`);
    }
    if (source.admission && !source.admission.claim(row.id, row.parentID)) {
      foreignSession();
    }
  }

  identities: HarnessCore["identities"] = async (ids, signal) => {
    signal?.throwIfAborted();
    const batches = new Map<
      HarnessCore,
      { source: Source; keys: Set<string> }
    >();
    for (const id of ids) {
      const source = this.#resolve(id);
      if (!source) continue;
      const key = this.#key(source, id);
      // A closed session is answered from the Directory, not from native.
      if (key && this.directory!.verdict(key).state !== "live") continue;
      let batch = batches.get(source.core);
      if (!batch) batches.set(source.core, batch = { source, keys: new Set() });
      batch.keys.add(id);
    }
    const parts = await Promise.all(
      [...batches.values()].map(async ({ source, keys }) => ({
        source,
        keys,
        rows: await readSource(
          source,
          () => source.core.identities([...keys], signal),
        ),
      })),
    );
    signal?.throwIfAborted();
    const result = new Map<string, SessionIdentity>();
    for (const { source, keys, rows } of parts) {
      for (const row of rows) {
        if (!keys.has(row.id)) continue;
        this.#accept(source, row.id, row);
        this.#found(source, row.id);
        result.set(row.id, row);
      }
      // Native answered and omitted these: they do not exist there.
      for (const id of keys) {
        const key = result.has(id) ? undefined : this.#key(source, id);
        if (key) this.directory!.missing(key);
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
      ));
    signal?.throwIfAborted();
    this.#accept(source, id, row);
    return owned(row, source.admission);
  };

  listMessages: HarnessCore["listMessages"] = async (id, opts, signal) => {
    signal?.throwIfAborted();
    const source = this.#require(id);
    const accept = (page: Awaited<ReturnType<HarnessCore["listMessages"]>>) => {
      signal?.throwIfAborted();
      if (page.sessionID !== id) {
        throw new Error(`Transcript returned ${page.sessionID} for ${id}`);
      }
      this.#accept(source, id, page.session);
      return source.admission
        ? {
          ...page,
          session: owned(page.session, source.admission),
        }
        : page;
    };
    return accept(
      await this.#guarded(
        source,
        id,
        () =>
          readSource(source, () =>
            source.core.listMessages(id, {
              ...opts,
              ...(opts.publish
                ? { publish: (page) => opts.publish!(accept(page)) }
                : {}),
            }, signal)),
      ),
    );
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
      ));
    signal?.throwIfAborted();
    if (page.sessionID !== id) {
      throw new Error(`History returned ${page.sessionID} for ${id}`);
    }
    if (opts.scope?.bodyOnly) return page;
    this.#accept(source, id, page.session);
    return source.admission
      ? {
        ...page,
        session: owned(page.session, source.admission),
      }
      : page;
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
    const pending = () => instances.default.initialInventoryPending;
    if (!pending()) return;
    const sources = typeof input.parentID === "string"
      ? [resolveSessionInstance(instances, this.ownership!, input.parentID)]
        .filter((owner) => owner !== undefined)
      : [...instances.values()];
    const pages = await Promise.all(sources.map(async (owner) => {
      const { admission } = this.#source(owner);
      const items = await owner.digest?.bridge.retainedList(input, signal) ??
        [];
      if (!admission?.active()) return [];
      return items.filter((item) => admission.claim(item.id, item.parentID))
        .map((item) => owned(item, admission));
    }));
    signal.throwIfAborted();
    // Do not send an unsettled result after the only refresh event was sent.
    if (!pending()) return;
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
    const owner = typeof input.parentID === "string"
      ? this.#require(input.parentID)
      : undefined;
    // Exact directory inventory may not be resident, especially after restart.
    // Ask each active source for bounded evidence; never start a source here.
    const sources = owner
      ? [owner]
      : this.instances
      ? [...this.instances.values()].filter((instance) => instance.serving)
        .map((instance) => this.#source(instance))
      : [this.standalone()];
    sources.sort((a, b) =>
      (a.admission?.instanceID ?? "").localeCompare(
        b.admission?.instanceID ?? "",
      )
    );
    const scope = JSON.stringify([
      sessionListKey({ ...input, before: undefined }),
      sources.map((
        { admission },
      ) => [admission?.instanceID, admission?.generation]),
    ]);
    const parent = input.parentID;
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
      if (!source.admission.active()) {
        throw new Error(
          `Session list source ${source.admission.instanceID} retired`,
        );
      }
      const items = page.items.filter((row) =>
        (typeof parent !== "string" || row.parentID === parent) &&
        source.admission!.claim(row.id, row.parentID)
      );
      for (const row of items) this.#found(source, row.id);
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
      key: JSON.stringify([scope, input.before ?? null]),
      read: async (signal) => {
        signal?.throwIfAborted();
        if (!sources.length) {
          missingSession(`No active session source for ${input.directory}`);
        }
        const aggregate = sources.length > 1;
        const combined = input.before?.startsWith("owners:");
        if (input.before && aggregate !== combined) this.#cursorChanged();
        if (!aggregate) {
          const { sortKeys: _sortKeys, ...page } = await read(
            sources[0],
            input.before,
            signal,
          );
          return page;
        }
        return await this.#merged(input, scope, sources, read, signal);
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
    }));
    const fill = async (shard: typeof shards[number]) => {
      while (!shard.items.length && shard.position.before !== null) {
        const { before, generation } = shard.position;
        const page = await read(shard.source, before, signal);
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
