// SPDX-License-Identifier: LGPL-3.0-only
import {
  type CapabilityName,
  type CommandOption,
  createCatalogCodecs,
  type HarnessState,
  LEGACY_CATALOG_INSTANCE,
  type PublicFailure,
  type ServerFrame,
} from "@otk/protocol";
import type { SidecarConnection } from "./connection.ts";
import {
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import { RequestFailure } from "./failures.ts";
import type { ClientIndex } from "./index.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import type { Selection } from "./session.ts";
import type { SidecarState } from "./sidecars.ts";
import type { StateFactory } from "./state.ts";
import type { CatalogOwner } from "./catalog-resource.ts";
import { instance } from "./harnesses.ts";
import {
  type ClientDirectoryCatalogs,
  createDirectoryCatalogs,
  type DirectoryCatalogLease,
  isTransientCatalogFailure,
} from "./directory-catalogs.ts";
import {
  createFrecencyCatalogs,
  type FrecencyCatalogLease,
} from "./frecency-catalogs.ts";
import {
  buildCachedDisplayCatalog,
  type LocalCache,
  toRetainedDisplayCatalog,
} from "./local-cache.ts";

/** A directory catalog's notices go through the Notice Center (addendum 2):
 * raised from the kind's published failure, whose identity the sidecar keeps
 * across its retries, and retired when that failure clears. */
export function catalogNotices(
  sidecarId: string,
  report: OperationReportPort,
): (
  directory: string,
  scope: string,
  failure: PublicFailure | undefined,
) => void {
  const live = new Map<string, () => void>();
  return (directory, scope, failure) => {
    const key = JSON.stringify([directory, scope]);
    live.get(key)?.();
    live.delete(key);
    if (!failure || isTransientCatalogFailure(failure)) return;
    const retire = report(operationFailure(
      new RequestFailure({
        ...failure,
        facts: {
          actionLabel: scope === "watch"
            ? "Preparing project choices"
            : `Loading ${scope}`,
          target: { sidecarId, directory },
          ...failure.facts,
        },
      }),
      {
        notice: {
          cause: JSON.stringify(["catalog", sidecarId, failure.diagnosticID]),
          revision: failure.diagnosticID,
        },
      },
    ));
    if (retire) live.set(key, retire);
  };
}

/** A read attempt's failure is evidence; the notice follows the catalog. */
function catalogDiagnostic(cause: unknown): void {
  console.warn("Catalog read failed", cause);
}

/** Record latest per-instance harness states and return keys that transitioned into connected. */
export function harnessReconnectCatalogTargets(
  entries: readonly (readonly [string, HarnessState])[],
  previousStates: Map<string, HarnessState>,
): string[] {
  const reconnected: string[] = [];
  for (const [key, next] of entries) {
    const previous = previousStates.get(key);
    previousStates.set(key, next);
    if (
      previous !== undefined && previous !== "connected" && next === "connected"
    ) {
      reconnected.push(key);
    }
  }
  return reconnected;
}

export function createServerCatalogs(o: {
  factory: StateFactory;
  index: Pick<ClientIndex, "getMetadata">;
  error?: (cause: unknown) => void;
  /** The Notice Center's delivery for catalog notices. */
  reportOperation?: OperationReportPort;
  pageReady?: (
    project: ProjectSelection,
    release: () => void,
  ) => void | (() => void);
  server(id: string): SidecarState | undefined;
  connection(id: string): SidecarConnection;
  catalogTarget(id: string, sessionID?: string): string | undefined;
  declares(id: string, capability: CapabilityName, sessionID?: string): boolean;
  localCache?(id: string): LocalCache | undefined;
  visibleProject(): ProjectSelection | undefined;
  selection(): Selection | undefined;
}) {
  const { factory, server, catalogTarget, declares } = o;
  const visibleRevision = factory({ value: 0 });
  const notifyVisible = () =>
    visibleRevision.update((r) => {
      r.value++;
    });
  const catalogs = new Map<string, Map<string, ClientDirectoryCatalogs>>();
  const harnessStates = new Map<string, Map<string, HarnessState>>();
  const frecencies = new Map<
    string,
    ReturnType<typeof createFrecencyCatalogs>
  >();
  let visibleCatalog: {
    key: string;
    directory: DirectoryCatalogLease;
    frecency: FrecencyCatalogLease;
    commands: CatalogOwner<CommandOption[]>;
    stopReady?: () => void;
  } | undefined;
  const directoryOwner = (id: string, target: string) => {
    let partition = catalogs.get(id);
    if (!partition) catalogs.set(id, partition = new Map());
    // The empty target is private to legacy welcomes without a named roster.
    const key = target || LEGACY_CATALOG_INSTANCE;
    let owner = partition.get(key);
    if (!owner) {
      const route = target ? { instance: target } : {};
      owner = createDirectoryCatalogs({
        codecs: createCatalogCodecs(),
        factory,
        diagnostic: o.reportOperation ? catalogDiagnostic : o.error,
        ...(o.reportOperation
          ? { noticed: catalogNotices(id, o.reportOperation) }
          : {}),
        supportsChoice: (kind) => {
          const value = server(id);
          const capabilities = value?.roster
            ? instance(value.roster, target || undefined)?.capabilities
            : value?.capabilities;
          return capabilities?.some((capability) => capability === kind) ??
            false;
        },
        initialCatalog: (directory) =>
          toRetainedDisplayCatalog(
            o.localCache?.(id)?.catalog(key, directory),
          ),
        onCatalogReady: (directory, catalog) => {
          const cache = o.localCache?.(id);
          if (!cache) return;
          const entry = buildCachedDisplayCatalog(
            key,
            directory,
            catalog,
            Date.now(),
          );
          if (entry) void cache.saveCatalog(entry);
        },
        watch: (directory) =>
          o.connection(id).rpc.start("catalogs.watch", {
            directory,
            ...route,
          }),
        retainFiles: (directory) =>
          o.connection(id).rpc.start("catalogs.watch", {
            directory,
            files: true,
            ...route,
          }),
        demand: (directory, kinds, intent, signal, known) =>
          o.connection(id).rpc.call("catalogs.demand", {
            directory,
            kinds,
            intent,
            ...known,
            ...route,
          }, signal),
        refresh: (directory, kinds, signal) =>
          o.connection(id).rpc.call("catalogs.refresh", {
            directory,
            kinds,
            ...route,
          }, signal)
            .then(() => {}),
      });
      partition.set(key, owner);
    }
    return owner;
  };
  const frecencyOwner = (id: string) => {
    let owner = frecencies.get(id);
    if (!owner) {
      owner = createFrecencyCatalogs(o.connection(id).rpc, factory);
      frecencies.set(id, owner);
    }
    return owner;
  };
  const bindVisibleCatalog = () => {
    const displayed = o.visibleProject();
    const selected = o.selection();
    const current = selected && selected.sidecarId === displayed?.sidecarId
      ? o.index.getMetadata(selected.sidecarId, selected.sessionID)
      : undefined;
    const project = displayed && current?.directory && !current.deleted
      ? { ...displayed, directory: current.directory }
      : displayed;
    const sessionID = selected?.sidecarId === project?.sidecarId
      ? selected?.sessionID
      : undefined;
    const target = project && catalogTarget(project.sidecarId, sessionID);
    const key = project && target !== undefined &&
        declares(project.sidecarId, "catalogs", sessionID)
      ? JSON.stringify([project.sidecarId, target, project.directory])
      : undefined;
    if (visibleCatalog?.key === key) return;
    visibleCatalog?.stopReady?.();
    visibleCatalog?.directory.release();
    visibleCatalog?.frecency.release();
    visibleCatalog = undefined;
    if (project && key !== undefined && target !== undefined) {
      const directory = directoryOwner(project.sidecarId, target).acquire(
        project.directory,
      );
      visibleCatalog = {
        key,
        directory,
        commands: directory.view("commands"),
        frecency: frecencyOwner(project.sidecarId).acquire(project.directory),
      };
      const lease = visibleCatalog.directory;
      const release = () => {
        if (visibleCatalog?.directory !== lease) return;
        void lease.warm(["models", "agents", "commands", "skills"]).catch((
          cause,
        ) => (o.reportOperation ? catalogDiagnostic : o.error)?.(cause));
      };
      const stopReady = (o.pageReady ?? ((_project, ready) => ready()))(
        project,
        release,
      );
      if (stopReady) visibleCatalog.stopReady = stopReady;
    }
    notifyVisible();
  };
  return {
    directoryOwner,
    frecencyOwner,
    bindVisibleCatalog,
    hydrateCached(id: string) {
      for (const owner of catalogs.get(id)?.values() ?? []) {
        owner.seedFromInitial?.();
      }
    },
    visibleCommands() {
      void visibleRevision.state.value;
      return visibleCatalog?.commands;
    },
    receive(id: string, frame: ServerFrame) {
      const partition = catalogs.get(id);
      let states = harnessStates.get(id);
      if (!states) harnessStates.set(id, states = new Map());
      if (frame.t === "welcome") {
        states.clear();
        const initialHarness = server(id)?.harness;
        if (initialHarness) states.set(LEGACY_CATALOG_INSTANCE, initialHarness);
        for (const item of frame.roster?.instances ?? []) {
          states.set(item.id, item.status);
        }
        for (const owner of partition?.values() ?? []) owner.receive(frame);
      } else if (frame.t === "harness") {
        const updates: Array<readonly [string, HarnessState]> = [];
        if (frame.target) {
          updates.push([frame.target.id, frame.target.status]);
        } else {
          updates.push([LEGACY_CATALOG_INSTANCE, frame.state]);
          const roster = server(id)?.roster;
          if (roster) {
            for (const item of roster.instances) {
              updates.push([item.id, item.status]);
            }
          }
        }
        const reconnected = new Set(
          harnessReconnectCatalogTargets(updates, states),
        );
        for (const [key, next] of updates) {
          const owner = partition?.get(key);
          if (!owner) continue;
          if (
            reconnected.has(key) ||
            (next === "connected" && owner.hasWatchFailure?.())
          ) {
            owner.reconnect?.();
          }
        }
      } else if (
        frame.t === "catalog.snapshot" || frame.t === "catalog.chunk"
      ) {
        const target = frame.t === "catalog.snapshot"
          ? frame.catalog.instance
          : frame.instance;
        partition?.get(target ?? LEGACY_CATALOG_INSTANCE)?.receive(frame);
      }
      frecencies.get(id)?.receive(frame);
      if (frame.t === "welcome" || frame.t === "harness") bindVisibleCatalog();
    },
    remove(id: string) {
      for (const owner of catalogs.get(id)?.values() ?? []) owner.stop();
      catalogs.delete(id);
      harnessStates.delete(id);
      frecencies.get(id)?.stop();
      frecencies.delete(id);
    },
    releaseVisible() {
      visibleCatalog?.stopReady?.();
      visibleCatalog?.directory.release();
      visibleCatalog?.frecency.release();
      visibleCatalog = undefined;
      notifyVisible();
    },
    stop() {
      for (const partition of catalogs.values()) {
        for (const owner of partition.values()) {
          owner.stop();
        }
      }
      for (const owner of frecencies.values()) owner.stop();
      catalogs.clear();
      harnessStates.clear();
      frecencies.clear();
    },
  };
}
