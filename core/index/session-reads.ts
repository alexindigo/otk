// SPDX-License-Identifier: LGPL-3.0-only
import {
  type HarnessCore,
  HarnessError,
  type SessionIdentity,
  type SessionListResult,
} from "@otk/harness";
import {
  OperationFailure,
  requestFingerprint,
  SESSION_LIST_SIZE,
  type SessionListInput,
  sessionListKey,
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

/** Bounded session acquisition. Placement and effect dispatch do not use this port. */
export class SessionReads {
  // Volatile scalar continuations; native cursors are opaque and can be long.
  // Keep the aggregate token fixed-size regardless of directory or owner count.
  #continuations = new Map<string, Continuation>();

  constructor(
    readonly standalone: () => Source,
    readonly instances?: InstanceRegistry,
    readonly ownership?: OwnershipMap,
  ) {}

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
        result.set(row.id, row);
      }
    }
    return [...new Set(ids)].flatMap((id) =>
      result.has(id) ? [result.get(id)!] : []
    );
  };

  getSession: HarnessCore["getSession"] = async (id, signal, purpose) => {
    signal?.throwIfAborted();
    const source = this.#require(id);
    const row = await readSource(
      source,
      () => source.core.getSession(id, signal, purpose),
    );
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
      await readSource(source, () =>
        source.core.listMessages(id, {
          ...opts,
          ...(opts.publish
            ? { publish: (page) => opts.publish!(accept(page)) }
            : {}),
        }, signal)),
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
    const page = await readSource(
      source,
      () => source.core.snapshotMessages!(id, opts, signal),
    );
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
    ) => {
      const page = await readSource(
        source,
        () => source.core.listSessions({ ...input, before }, signal),
      );
      signal?.throwIfAborted();
      if (!source.admission) return page;
      if (!source.admission.active()) {
        throw new Error(
          `Session list source ${source.admission.instanceID} retired`,
        );
      }
      return {
        ...page,
        items: page.items.filter((row) =>
          (typeof parent !== "string" || row.parentID === parent) &&
          source.admission!.claim(row.id, row.parentID)
        ).map((row) => owned(row, source.admission)),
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
        if (!aggregate) return await read(sources[0], input.before, signal);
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
    ) => Promise<SessionListResult>,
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
      items: [] as SessionListResult["items"],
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
        shard.items = page.items.filter((row) =>
          !prior || order(row, prior.last) > 0
        ).sort(order);
        shard.next = page.older;
        if (!shard.items.length) shard.position.before = shard.next;
      }
    };
    await Promise.all(shards.map(fill));
    const items: SessionListResult["items"] = [];
    const limit = input.limit ?? SESSION_LIST_SIZE;
    while (items.length < limit) {
      const shard = shards.filter(({ items }) =>
        items.length
      ).sort((a, b) => order(a.items[0], b.items[0]))[0];
      if (!shard) {
        break;
      }
      items.push(shard.items.shift()!);
      if (!shard.items.length) {
        shard.position.before = shard.next;
        if (items.length < limit) {
          await fill(shard);
        }
      }
    }
    const positions = shards.map(({ position }) => position);
    const last = items.at(-1);
    let older = null;
    if (last && positions.some(({ before }) => before !== null)) {
      // A partial shard is read again from its opaque cursor. The global key
      // skips already emitted rows without relying on a mutable shard offset.
      const state = {
        scope,
        last: { id: last.id, timeUpdated: last.timeUpdated },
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
