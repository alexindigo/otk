// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionIndexView } from "@otk/harness";
import {
  type DiagnosticSink,
  isCancellation,
  latestTerminal,
} from "@otk/protocol";
import type { ServingDiagnostics } from "../diagnostics.ts";
import type { OwnershipMap } from "../index/ownership.ts";
import type { IndexStore } from "../index/store.ts";
import type { InstanceRegistry, InstanceRuntime } from "../instances.ts";
import { DigestBridge, type DigestBridgeOptions } from "./bridge.ts";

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
      & Pick<DigestBridgeOptions, "provider" | "native" | "policy" | "reads">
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
      metadata: (entries) => {
        const index = this.#index;
        if (!index) return;
        for (const entry of entries) {
          const current = index.getMetadata(entry.id);
          index.upsertMetadata(
            current && options.keepNewerMetadata &&
              current.timeUpdated > entry.timeUpdated
              ? {
                ...current,
                activity: {
                  ...current.activity,
                  delivered: entry.activity?.delivered,
                },
              }
              : current
              ? {
                ...entry,
                status: current.status,
                retry: current.retry,
                attention: current.attention,
                activityAuthority: current.activityAuthority,
                activity: {
                  ...entry.activity,
                  ...current.activity,
                  ...latestTerminal(entry.activity, current.activity),
                  delivered: entry.activity?.delivered,
                },
              }
              : entry,
          );
        }
      },
      publish: ({ sessionID, revision, delta }) => {
        const index = this.#index;
        if (!index) return;
        const wasDeleted = !!index.get(sessionID)?.deleted;
        if (
          index.applyDigest({ id: sessionID, revision, ...delta }) &&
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
  for (const instance of instances.values()) {
    const digest = instance.digest;
    if (!digest) continue;
    digest.bindIndex(index.scoped(ownership.scope(instance.publication())));
    bridges.set(instance.descriptor.id, digest.bridge);
  }
  // Legacy cold links and retained references may predate durable ownership.
  // In a singleton the sole native inventory can prove them; multi-instance
  // reads must never probe a guessed owner. No lookup itself claims the ID.
  const owner = (id: string) =>
    ownership.get(id) ??
      (instances.size === 1 ? instances.default.descriptor.id : undefined);
  const digestFor = (id: string) => bridges.get(owner(id) ?? "");
  if (bridges.size) {
    index.turnLoader = (id) => {
      const bridge = digestFor(id);
      if (!bridge) return;
      void bridge.hydrate([id], signal, true).catch((error) => {
        if (!isCancellation(error)) {
          diagnostic(
            "warn",
            `session digest (${bridge.options.instance})`,
            error,
          );
        }
      });
    };
  }
  return {
    bridges,
    owner,
    attention: (id: string) => digestFor(id)?.attention(id),
    async hydrate(ids: readonly string[], signal?: AbortSignal) {
      const groups = new Map<InstanceRuntime, string[]>();
      for (const id of ids) {
        const key = owner(id);
        const instance = key === undefined ? undefined : instances.get(key);
        if (!instance?.harness.core.hydrate) continue;
        const group = groups.get(instance);
        if (group) group.push(id);
        else groups.set(instance, [id]);
      }
      await Promise.all(
        [...groups].map(async ([instance, keys]) => {
          try {
            await instance.harness.core.hydrate!(keys, signal);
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
