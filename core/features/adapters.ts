// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterSet,
  AdapterSetting,
  AdapterSettingsSnapshot,
  ServerFrame,
} from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import type { AdapterSettingsStore } from "@otk/store";
import { resolveAdapterEnabled } from "../adapter-settings.ts";
import type { ServiceConfig } from "../config/schema.ts";
import {
  localExecution,
  localWrite,
  metadataReceipt,
  readExecution,
} from "../requests/policies.ts";
import type { FrameSource } from "../ws/connections.ts";
import type { RpcRegistry } from "../ws/registry.ts";

declare module "@otk/protocol" {
  interface RequestReceipts {
    "adapter-settings": null;
  }
}

export type AdapterRegistration = Pick<
  AdapterSetting,
  "kind" | "label" | "description"
>;

export interface LiveAdapterSettings {
  /** Prepare any needed discovery; the returned check runs at the write boundary. */
  admit(change: AdapterSet): (() => void) | Promise<() => void>;
  reconcile(change: AdapterSet): void | Promise<void>;
}

export function adapterSettingsSnapshot(
  registrations: readonly AdapterRegistration[],
  config: ServiceConfig["adapters"],
  saved: ReadonlyMap<string, boolean>,
  applied: ReadonlySet<string>,
): AdapterSettingsSnapshot {
  return {
    items: registrations.map(function setting(registration) {
      return {
        ...registration,
        enabled: resolveAdapterEnabled(registration.kind, config, saved),
        applied: applied.has(registration.kind),
        locked: config.override,
      };
    }),
  };
}

export function parseAdapterSet(
  raw: Record<string, unknown>,
  registered: ReadonlySet<string>,
): AdapterSet {
  if (
    Object.keys(raw).some((key) =>
      key !== "kind" && key !== "enabled" && key !== "force"
    ) || typeof raw.kind !== "string" || !registered.has(raw.kind) ||
    typeof raw.enabled !== "boolean" ||
    Object.hasOwn(raw, "force") && typeof raw.force !== "boolean"
  ) {
    throw new HarnessError(
      "params",
      "Unknown adapter or invalid enabled value",
    );
  }
  return {
    kind: raw.kind,
    enabled: raw.enabled,
    ...(typeof raw.force === "boolean" ? { force: raw.force } : {}),
  };
}

export function registerAdapterSettings(
  rpc: RpcRegistry,
  store: AdapterSettingsStore,
  config: ServiceConfig["adapters"],
  registrations: readonly AdapterRegistration[],
  applied: Set<string>,
  live?: LiveAdapterSettings,
): FrameSource {
  const registered = new Set(registrations.map(function kind(row) {
    return row.kind;
  }));
  const listeners = new Set<(frame: ServerFrame) => void>();
  let toggling: Promise<void> | undefined;
  function list() {
    return adapterSettingsSnapshot(
      registrations,
      config,
      live
        ? new Map(registrations.map(({ kind }) => [kind, applied.has(kind)]))
        : store.list(),
      applied,
    );
  }
  function snapshot(): ServerFrame {
    return { t: "adapters", ...list() };
  }
  function publish(): void {
    const frame = snapshot();
    for (const listener of listeners) listener(frame);
  }
  function applySetting(change: AdapterSet): void {
    if (change.enabled) applied.add(change.kind);
    else applied.delete(change.kind);
    publish();
  }
  function compensateReconcileFailure(
    change: AdapterSet,
    cause: unknown,
  ): never {
    try {
      // A standalone set opens a new transaction after the original receipt.
      store.set(change.kind, !change.enabled, Date.now());
    } catch (compensationFailure) {
      // The failed transaction left the originally committed setting intact.
      applySetting(change);
      throw new AggregateError(
        [cause, compensationFailure],
        `Failed to reconcile and restore adapter setting for ${change.kind}`,
        { cause },
      );
    }
    throw cause;
  }
  function resource() {
    return { resource: "adapter-settings" };
  }
  function noParams(raw: Record<string, unknown>) {
    if (Object.keys(raw).length) {
      throw new HarnessError("params", "adapters.list takes no parameters");
    }
  }
  const receipt = metadataReceipt(
    "adapter-settings",
    function parseReceipt(value) {
      if (value !== null) {
        throw new TypeError(
          "Invalid adapter settings receipt",
        );
      }
      return null;
    },
  );
  rpc.register("adapters.list", {
    execution: readExecution(resource),
    params: noParams,
    handler: list,
  });
  rpc.register("adapters.set", {
    execution: localExecution<AdapterSet, null>(resource, receipt),
    params: function params(raw) {
      return parseAdapterSet(raw, registered);
    },
    async handler(ctx, change) {
      const previous = toggling;
      const gate = Promise.withResolvers<void>();
      toggling = gate.promise;
      const wait = <R>(pending: Promise<R>) =>
        ctx.execution?.wait?.(pending) ?? pending;
      try {
        if (previous) await wait(previous);
        ctx.execution?.signal.throwIfAborted();
        if (config.override) {
          throw new HarnessError("params", "Set in configuration");
        }
        const changed =
          (live ? applied.has(change.kind) : store.list().get(change.kind)) !==
            change.enabled;
        const preparing = changed ? live?.admit(change) : undefined;
        const admit = preparing instanceof Promise
          ? await wait(preparing)
          : preparing;
        ctx.execution?.signal.throwIfAborted();
        const result = localWrite(ctx, function save(tx) {
          if (changed) {
            admit?.();
            store.set(change.kind, change.enabled, Date.now(), tx);
            if (!live) store.db.afterCommit(tx, publish);
          }
          return null;
        }, receipt);
        if (live && changed) {
          // The receipt is durable now. Finish reconciliation even if the
          // original caller disconnects while an old adapter is stopping.
          try {
            await live.reconcile(change);
          } catch (cause) {
            compensateReconcileFailure(change, cause);
          }
          applySetting(change);
        }
        return result;
      } finally {
        if (toggling === gate.promise) toggling = undefined;
        gate.resolve();
      }
    },
  });
  return {
    snapshot,
    listen: function listen(listener) {
      listeners.add(listener);
      return function unlisten() {
        listeners.delete(listener);
      };
    },
  };
}
