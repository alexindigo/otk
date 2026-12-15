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
    Object.keys(raw).length !== 2 || typeof raw.kind !== "string" ||
    !registered.has(raw.kind) || typeof raw.enabled !== "boolean"
  ) {
    throw new HarnessError(
      "params",
      "Unknown adapter or invalid enabled value",
    );
  }
  return { kind: raw.kind, enabled: raw.enabled };
}

export function registerAdapterSettings(
  rpc: RpcRegistry,
  store: AdapterSettingsStore,
  config: ServiceConfig["adapters"],
  registrations: readonly AdapterRegistration[],
  applied: ReadonlySet<string>,
): FrameSource {
  const registered = new Set(registrations.map(function kind(row) {
    return row.kind;
  }));
  const listeners = new Set<(frame: ServerFrame) => void>();
  function list() {
    return adapterSettingsSnapshot(
      registrations,
      config,
      store.list(),
      applied,
    );
  }
  function snapshot(): ServerFrame {
    return { t: "adapters", ...list() };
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
    handler: function set(ctx, change) {
      if (config.override) {
        throw new HarnessError("params", "Set in configuration");
      }
      return localWrite(ctx, function save(tx) {
        if (store.list().get(change.kind) !== change.enabled) {
          store.set(change.kind, change.enabled, Date.now(), tx);
          store.db.afterCommit(tx, function publish() {
            const frame = snapshot();
            for (const listener of listeners) listener(frame);
          });
        }
        return null;
      }, receipt);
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
