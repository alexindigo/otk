// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionIndexView } from "@otk/harness";
import {
  type DiagnosticSink,
  isCancellation,
  latestTerminal,
  type SessionMetadata,
} from "@otk/protocol";
import type { ServingDiagnostics } from "../diagnostics.ts";
import type { OwnershipMap } from "../index/ownership.ts";
import type { IndexStore } from "../index/store.ts";
import type { InstanceRegistry, InstanceRuntime } from "../instances.ts";
import { DigestBridge, type DigestBridgeOptions } from "./bridge.ts";
import type { ReaderDeliveries } from "./protocol.ts";

/** Composition of a single runtime's transport and generation-bound publications. */
export class InstanceDigest {
  readonly bridge: DigestBridge;
  #index?: SessionIndexView;
  constructor(
    readonly descriptor: {
      readonly id: string;
      readonly digestStatePath: string;
    },
    options:
      & Pick<
        DigestBridgeOptions,
        | "provider"
        | "native"
        | "background"
        | "managedReader"
        | "policy"
        | "reads"
      >
      & {
        /** V2's cache metadata may be older than the live row. */
        keepNewerMetadata?: boolean;
        deletionChanged?(id: string, deleted: boolean): void;
      },
    diagnostic: DiagnosticSink,
    diagnostics?: ServingDiagnostics,
  ) {
    const instance = descriptor.id;
    this.bridge = new DigestBridge({
      provider: options.provider,
      native: options.native,
      background: options.background,
      managedReader: options.managedReader,
      policy: options.policy,
      reads: options.reads,
      statePath: descriptor.digestStatePath,
      instance,
      section: diagnostics?.section,
      pressure: diagnostics?.pressure &&
        ((value) => diagnostics.pressure!(value, instance)),
      admission: diagnostics?.admission &&
        (() => diagnostics.admission!(instance)),
      diagnostic: (error) =>
        diagnostic("warn", `session digest (${instance})`, error),
      metadata: (entries, terminalInventory, deliveries) => {
        const index = this.#index;
        if (!index) return;
        const admitted = terminalInventory
          ? entries.filter(({ id }) =>
            !index.get(id)?.deleted &&
            (!deliveries?.[id]?.existingOnly || !!index.getMetadata(id))
          )
          : entries;
        // Retire the disproved receipts first, so the rows published next
        // already carry the resulting verdict.
        const withdrawn = withdrawnDeliveries(entries, deliveries);
        if (withdrawn.length) index.withdrawDeliveries(withdrawn);
        index.upsertCatalog(admitted, (entry, current) => {
          if (terminalInventory) {
            return mergeTerminalInventory(
              entry,
              current,
              deliveries?.[entry.id],
            );
          }
          if (!current) return entry;
          if (
            options.keepNewerMetadata && current.timeUpdated > entry.timeUpdated
          ) {
            return options.managedReader ? current : {
              ...current,
              activity: {
                ...current.activity,
                delivered: entry.activity?.delivered,
              },
            };
          }
          return {
            ...entry,
            status: current.status,
            retry: current.retry,
            attention: current.attention,
            activityAuthority: current.activityAuthority,
            activity: {
              ...entry.activity,
              ...current.activity,
              ...latestTerminal(entry.activity, current.activity),
              delivered: options.managedReader
                ? current.activity?.delivered
                : entry.activity?.delivered,
            },
          };
        });
      },
      publish: ({ sessionID, revision, delta, sequence }) => {
        const index = this.#index;
        if (!index) return;
        const wasDeleted = !!index.get(sessionID)?.deleted;
        if (
          index.applyDigest({ id: sessionID, revision, ...delta }, sequence) &&
          (delta.deleted || wasDeleted)
        ) {
          options.deletionChanged?.(sessionID, !!delta.deleted);
        }
      },
      unready: (ids) => {
        const index = this.#index;
        if (!index) return;
        for (const id of ids) {
          const entry = index.get(id);
          if (!entry) continue;
          const { turns: _turns, ...summary } = entry.digest;
          index.applyDigest({
            id,
            revision: summary.revision,
            summary: { ...summary, refreshing: true, stale: true },
            turns: { upsert: {}, remove: [] },
            deleted: entry.deleted ?? null,
          });
        }
      },
    });
  }

  bindIndex(index: SessionIndexView): void {
    if (this.#index) throw new Error("Instance digest index already bound");
    this.#index = index;
  }

  /** Only derived helper evidence crosses into the native transcript owner. */
  readonly helperEvidence: Pick<SessionIndexView, "helper" | "observeDigest"> =
    {
      helper: (id) => this.#index?.helper(id),
      observeDigest: (listener) =>
        this.#index?.observeDigest(listener) ?? (() => {}),
    };
}

/** Only a named withdrawal counts; a missing patch retains the receipt. */
function withdrawnDeliveries(
  entries: readonly SessionMetadata[],
  deliveries: ReaderDeliveries | undefined,
): string[] {
  return [
    ...new Set(
      entries.flatMap(({ id }) =>
        deliveries?.[id]?.receipt === null ? [id] : []
      ),
    ),
  ];
}

/** Historical rows enrich the canonical row before observers can grant a receipt. */
function mergeTerminalInventory(
  entry: SessionMetadata,
  current: SessionMetadata | undefined,
  patch: ReaderDeliveries[string] | undefined,
): SessionMetadata {
  if (!current) return mergeReaderDelivery(entry, patch);
  if ("deleted" in current && current.deleted) return current;
  if (patch?.existingOnly) return mergeReaderDelivery(current, patch);
  const live = current.timeUpdated >= entry.timeUpdated;
  return mergeReaderDelivery({
    ...(live ? current : entry),
    status: current.status,
    retry: current.retry,
    attention: current.attention,
    activityAuthority: current.activityAuthority,
    activity: {
      ...current.activity,
      ...latestTerminal(entry.activity, current.activity),
    },
  }, patch);
}

function mergeReaderDelivery(
  row: SessionMetadata,
  patch: ReaderDeliveries[string] | undefined,
): SessionMetadata {
  if (!patch) return row;
  const { receipt } = patch;
  if (
    receipt && (receipt.parentID !== row.parentID ||
      receipt.runID !== row.activity?.runID ||
      receipt.terminal !== row.activity?.terminal)
  ) return row;
  const activity = { ...row.activity };
  if (receipt) activity.delivered = receipt;
  else delete activity.delivered;
  return { ...row, activity };
}

type InboxReplay = {
  signal: AbortSignal;
  keys: Set<string>;
  reads: number;
  release(): void;
};

/** Keys still absent from the index after a completed native lookup do not
 * exist on that native instance. */
export function absentAfterHydration(
  requested: readonly string[],
  hasMetadata: (id: string) => boolean,
): string[] {
  return requested.filter((id) => !hasMetadata(id));
}

/** Shared consumers use durable ownership, never provider kind or an ID prefix. */
export function bindInstanceDigests(
  instances: InstanceRegistry,
  index: IndexStore,
  ownership: OwnershipMap,
  diagnostic: DiagnosticSink,
  signal = new AbortController().signal,
) {
  const bridges = new Map<string, DigestBridge>();
  const recoveryStops = new Map<string, () => void>();
  const bridgeListeners = new Set<() => void>();
  const absentListeners = new Set<(ids: readonly string[]) => void>();
  // Legacy cold links and retained references may predate durable ownership.
  // In a singleton the sole native inventory can prove them; multi-instance
  // reads must never probe a guessed owner. No lookup itself claims the ID.
  const owner = (id: string) =>
    ownership.get(id) ??
      (instances.size === 1 ? instances.default.descriptor.id : undefined);
  const digestFor = (id: string) => bridges.get(owner(id) ?? "");
  const ensureTurnLoader = () => {
    if (index.turnLoader || (!bridges.size && !instances.expandable)) return;
    index.turnLoader = (id, leaseSignal) => {
      const bridge = digestFor(id);
      if (!bridge) return;
      const loadSignal = leaseSignal
        ? AbortSignal.any([signal, leaseSignal])
        : signal;
      void bridge.loadTurns(id, loadSignal).catch((error) => {
        if (!isCancellation(error)) {
          diagnostic(
            "warn",
            `session digest (${bridge.options.instance})`,
            error,
          );
        }
      });
    };
  };
  const reloadOwnedTurnLeases = (
    instanceID: string,
    onlyIncomplete: boolean,
  ) => {
    const ids = onlyIncomplete
      ? index.incompleteTurnLeases()
      : index.activeTurnLeases();
    for (const id of ids) {
      if (owner(id) === instanceID) index.reloadTurnLease(id);
    }
  };
  const reportAbsent = (
    instance: InstanceRuntime,
    requested: readonly string[],
    sig: AbortSignal | undefined,
  ): void => {
    if (sig?.aborted || !instance.serving || !absentListeners.size) return;
    const absent = absentAfterHydration(
      requested,
      (id) => !!index.getMetadata(id),
    );
    if (!absent.length) return;
    for (const listener of absentListeners) listener(absent);
  };
  const add = (instance: InstanceRuntime) => {
    const digest = instance.digest;
    if (!digest) return;
    digest.bindIndex(index.scoped(ownership.scope(instance.publication())));
    bridges.set(instance.descriptor.id, digest.bridge);
    ensureTurnLoader();
    recoveryStops.get(instance.descriptor.id)?.();
    recoveryStops.set(
      instance.descriptor.id,
      digest.bridge.observeRecovery(() =>
        reloadOwnedTurnLeases(instance.descriptor.id, false)
      ),
    );
    reloadOwnedTurnLeases(instance.descriptor.id, true);
    for (const listener of bridgeListeners) listener();
  };
  for (const instance of instances.values()) add(instance);
  ensureTurnLoader();
  const stopAdding = instances.onAdd(add);
  const stopRemoving = instances.onRemove((instance) => {
    recoveryStops.get(instance.descriptor.id)?.();
    recoveryStops.delete(instance.descriptor.id);
    if (bridges.delete(instance.descriptor.id)) {
      for (const listener of bridgeListeners) listener();
    }
  });
  const stopAdmitted = ownership.observeAdmission((id) => {
    if (index.turnResidency(id) === "loading" && digestFor(id)) {
      index.reloadTurnLease(id);
    }
  });
  const closed = new AbortController();
  const lifetime = AbortSignal.any([closed.signal, signal]);
  const pending = new WeakMap<InstanceRuntime, Map<AbortSignal, InboxReplay>>();
  function inboxReplay(
    instance: InstanceRuntime,
    bridge: DigestBridge,
    request: AbortSignal,
  ): InboxReplay {
    const views = pending.get(instance) ?? new Map<AbortSignal, InboxReplay>();
    pending.set(instance, views);
    const active = views.get(request);
    if (active) return active;

    const replaySignal = AbortSignal.any([
      lifetime,
      request,
      instance.publicationSignal,
    ]);
    let unsubscribe: (() => void) | undefined;
    let replaying = false;
    const keys = new Set<string>();
    const entry: InboxReplay = {
      signal: replaySignal,
      keys,
      reads: 0,
      release,
    };
    function cleanup() {
      unsubscribe?.();
      replaySignal.removeEventListener("abort", cleanup);
      views.delete(request);
      keys.clear();
    }
    async function replay() {
      while (keys.size && instance.serving && !replaySignal.aborted) {
        const missing: string[] = [];
        let count = 0;
        for (const id of keys) {
          keys.delete(id);
          if (!index.getMetadata(id) && owner(id) === instance.descriptor.id) {
            missing.push(id);
          }
          if (++count === bridge.publishrows) break;
        }
        if (missing.length) {
          const nativeHydrate = instance.harness.core.hydrate;
          if (nativeHydrate) {
            await nativeHydrate(missing, replaySignal);
            reportAbsent(instance, missing, replaySignal);
          }
        } else if (keys.size) {
          // Inventory can satisfy an entire chunk; still yield before the next.
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
    }
    function release() {
      // Completion may race retained reads already in flight for this view.
      if (entry.reads || replaying || replaySignal.aborted) return;
      if (!keys.size) return cleanup();
      if (instance.initialInventoryPending) return;
      if (!instance.serving) return cleanup();
      // Bootstrap and the socket baseline never join the native replay.
      replaying = true;
      void Promise.resolve().then(replay).catch((error) => {
        keys.clear();
        if (!replaySignal.aborted && !isCancellation(error)) {
          diagnostic(
            "warn",
            `session digest (${instance.descriptor.id})`,
            error,
          );
        }
      }).finally(() => {
        replaying = false;
        release();
      });
    }
    if (!replaySignal.aborted) {
      views.set(request, entry);
      replaySignal.addEventListener("abort", cleanup, { once: true });
      if (instance.initialInventoryPending) {
        unsubscribe = instance.onInitialInventoryComplete(release);
      }
    }
    return entry;
  }
  async function hydrateInboxOwner(
    instance: InstanceRuntime,
    keys: readonly string[],
    requestSignal?: AbortSignal,
    options?: { mode?: "view"; selected?: string },
  ): Promise<void> {
    const bridge = instance.digest?.bridge;
    if (
      !bridge ||
      (options?.mode !== "view" && !instance.initialInventoryPending)
    ) {
      const nativeHydrate = instance.harness.core.hydrate;
      if (!nativeHydrate) return;
      await nativeHydrate(keys, requestSignal);
      reportAbsent(instance, keys, requestSignal);
      return;
    }
    const entry = inboxReplay(instance, bridge, requestSignal ?? signal);
    entry.reads++;
    try {
      entry.signal.throwIfAborted();
      await bridge.hydrate(keys, entry.signal, true, { turns: false });
      // A selected view needs its exact route before it attaches. Once native
      // is ready, a cache miss must not fall behind the population walk.
      const selected = options?.selected;
      if (
        selected && keys.includes(selected) && instance.nativeReady &&
        !index.getMetadata(selected)
      ) {
        await instance.harness.core.hydrate?.([selected], entry.signal, {
          priority: "interactive",
        });
      }
      // Inventory is not exhaustive (e.g. V1 root scans omit children).
      // Defer only misses, never turn an unknown key into an empty row.
      entry.signal.throwIfAborted();
      for (const id of keys) {
        if (!index.getMetadata(id)) entry.keys.add(id);
      }
    } finally {
      entry.reads--;
      entry.release();
    }
  }
  return {
    bridges,
    observeBridges(listener: () => void) {
      bridgeListeners.add(listener);
      return () => bridgeListeners.delete(listener);
    },
    observeAbsent(listener: (ids: readonly string[]) => void) {
      absentListeners.add(listener);
      return () => absentListeners.delete(listener);
    },
    projectEvidence: instances.default.digest?.bridge.projectEvidence.bind(
      instances.default.digest.bridge,
    ),
    close: () => {
      closed.abort();
      stopAdding();
      stopRemoving();
      stopAdmitted();
      for (const stop of recoveryStops.values()) stop();
      recoveryStops.clear();
      bridgeListeners.clear();
      absentListeners.clear();
    },
    owner,
    attention: (id: string) => digestFor(id)?.attention(id),
    async hydrate(
      ids: readonly string[],
      signal?: AbortSignal,
      options?: { mode?: "view"; selected?: string },
    ) {
      const groups = new Map<InstanceRuntime, string[]>();
      for (const id of ids) {
        const key = owner(id);
        const instance = key === undefined ? undefined : instances.get(key);
        if (!instance?.serving) continue;
        const group = groups.get(instance);
        if (group) group.push(id);
        else groups.set(instance, [id]);
      }
      await Promise.all(
        [...groups].map(async ([instance, keys]) => {
          try {
            await hydrateInboxOwner(instance, keys, signal, options);
          } catch (error) {
            // A failed worker cannot discard the other owners' inbox state.
            if (instances.size === 1 || signal?.aborted) throw error;
            if (!isCancellation(error)) {
              diagnostic(
                "warn",
                `session digest (${instance.descriptor.id})`,
                error,
              );
            }
          }
        }),
      );
    },
    interactive: (token: string, active: boolean) => {
      // Currently these are process-wide ingress/dispatch pressure signals.
      for (const bridge of bridges.values()) bridge.interactive(token, active);
    },
    requested: () => {
      for (const bridge of bridges.values()) bridge.requested();
    },
    discoveryProject: (directory: string, active: boolean) =>
      // Directory-only work still uses the legacy placement target.
      instances.default.digest?.bridge.discoveryProject(directory, active),
  };
}
