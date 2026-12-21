// SPDX-License-Identifier: LGPL-3.0-only
import {
  type CapabilityName,
  type HarnessInstance,
  type HarnessRoster,
  instanceLabel,
  OTHER_CONTAINER_PROGRAM,
  type ServerFrame,
} from "@otk/protocol";
import type { SidecarConnection } from "./connection.ts";
import type { OperationReportPort } from "./failure-features.ts";
import { instance } from "./harnesses.ts";
import type { ProgramsReplica } from "./programs.ts";
import {
  createProviderControls,
  type ProviderControls,
  type ProviderList,
  type ProviderTools,
} from "./providers.ts";
import type { ServerResources } from "./server-resources.ts";
import type { SidecarState } from "./sidecars.ts";
import type { StateFactory } from "./state.ts";

type ProviderPorts = Pick<
  ServerResources,
  | "providerControls"
  | "chooseProviderInstance"
  | "providerTarget"
  | "observeProviders"
>;

export function defaultProviderInstance(
  roster: HarnessRoster | undefined,
  session?: HarnessInstance,
): HarnessInstance | undefined {
  return (session?.id === OTHER_CONTAINER_PROGRAM ? undefined : session) ??
    instance(roster, "host") ??
    (roster?.default === OTHER_CONTAINER_PROGRAM
      ? roster.instances.find((target) => target.id !== OTHER_CONTAINER_PROGRAM)
      : instance(roster));
}

interface ProviderInventory {
  list: ProviderList;
  tools: ProviderTools;
  changed(): Promise<void>;
}

const inventories = new Map<
  string,
  ProviderInventory & {
    references: number;
    unobserve(): void;
  }
>();

export function acquireProviderInventory(
  serverId: string,
  scopeKey: string,
  controls: Pick<ProviderControls, "list" | "tools">,
  directory: string | undefined,
  observe: (listener: () => void) => () => void,
): ProviderInventory & { release(): void } {
  const key = JSON.stringify([serverId, scopeKey, directory ?? ""]);
  let inventory = inventories.get(key);
  if (!inventory) {
    const list = controls.list({ directory });
    const tools = controls.tools();
    const changed = async function changed() {
      await Promise.all([list.refresh(true), tools.refresh()]);
    };
    const unobserve = list.state.tag === "unsupported"
      ? () => {}
      : observe(changed);
    inventory = { list, tools, changed, references: 0, unobserve };
    inventories.set(key, inventory);
    void Promise.all([list.refresh(), tools.refresh()]);
  }
  const shared = inventory;
  shared.references++;
  let released = false;
  return {
    list: shared.list,
    tools: shared.tools,
    changed: shared.changed,
    release() {
      if (released) return;
      released = true;
      if (--shared.references !== 0) return;
      inventories.delete(key);
      shared.unobserve();
      shared.list.dispose();
      shared.tools.dispose();
    },
  };
}

export function createServerProviders(o: {
  factory: StateFactory;
  reportOperation?: OperationReportPort;
  server(id: string): SidecarState | undefined;
  connection(id: string): SidecarConnection;
  connected(id: string): boolean;
  linked(id: string, sessionID?: string): boolean;
  declares(id: string, capability: CapabilityName, sessionID?: string): boolean;
  harnessFor(id: string, sessionID?: string): ReturnType<typeof instance>;
  programs(id: string): ProgramsReplica;
}): ProviderPorts & { receive(id: string, frame: ServerFrame): void } {
  const { factory, server, connected, linked, declares, harnessFor } = o;
  const providerListeners = new Map<string, Set<() => void>>();
  const providerChoices = factory<Record<string, string>>({});
  const providerKey = (id: string, target?: string) =>
    JSON.stringify([id, target ?? server(id)?.roster?.default ?? ""]);
  return {
    receive(id, frame) {
      if (frame.t === "providers.changed") {
        for (
          const listener
            of providerListeners.get(providerKey(id, frame.instance)) ?? []
        ) listener();
      }
    },
    providerControls: (id, scope, unavailable) => {
      const sidecar = server(id);
      const selected = scope?.instance
        ? instance(sidecar?.roster, scope.instance)
        : undefined;
      return createProviderControls(
        o.connection(id).rpc,
        factory,
        scope,
        {
          report: o.reportOperation,
          target: {
            sidecarId: id,
            label: selected
              ? instanceLabel(selected, o.programs(id).profile(selected.id))
              : sidecar?.label,
          },
          unavailable,
          externalTools: (selected ?? instance(sidecar?.roster))?.capabilities
            .includes("externalTools"),
        },
      );
    },
    chooseProviderInstance(id, target) {
      const roster = server(id)?.roster;
      if ((roster?.instances.length ?? 0) > 1 && instance(roster, target)) {
        providerChoices.update((state) => {
          state[id] = target;
        });
      }
    },
    providerTarget(id, selection, instanceID) {
      const sidecar = server(id);
      if (!connected(id)) return;
      const sessionID = selection?.sidecarId === id
        ? selection.sessionID
        : undefined;
      const roster = sidecar?.roster;
      const many = !!roster && roster.instances.length > 1;
      if (
        many
          ? !roster.instances.some((i) => i.capabilities.includes("providers"))
          : !linked(id, sessionID) || !declares(id, "providers", sessionID)
      ) return;
      const target = instanceID !== undefined
        ? instance(roster, instanceID)
        : many
        ? (providerChoices.state[id]
          ? instance(roster, providerChoices.state[id])
          : undefined) ??
          defaultProviderInstance(
            roster,
            sessionID ? harnessFor(id, sessionID) : undefined,
          )
        : defaultProviderInstance(roster);
      if (roster && !target) return;
      const principal = o.connection(id).principal;
      const scope = {
        ...(many && target ? { instance: target.id } : {}),
        ...(target?.providerGeneration && principal !== undefined
          ? { generation: target.providerGeneration, principal }
          : {}),
      };
      const unavailable =
        many && target && !target.capabilities.includes("providers")
          ? "This instance does not support provider settings."
          : many && target?.status !== "connected"
          ? "This instance is not connected."
          : undefined;
      return {
        key: JSON.stringify([
          sidecar?.connectionVersion,
          target?.id,
          scope,
          unavailable,
        ]),
        scope,
        choices: instanceID === undefined && many && target
          ? {
            selected: target.id,
            options: roster.instances.map((row) => ({
              value: row.id,
              label: instanceLabel(row, o.programs(id).profile(row.id), true),
            })),
          }
          : undefined,
        unavailable,
      };
    },
    observeProviders(id, listener, target) {
      const key = providerKey(id, target);
      const listeners = providerListeners.get(key) ?? new Set<() => void>();
      providerListeners.set(key, listeners);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) providerListeners.delete(key);
      };
    },
  };
}
