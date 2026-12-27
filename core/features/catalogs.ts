// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import {
  type CatalogChunkKinds,
  type CatalogCodec,
  type CatalogCodecs,
  type CatalogDemand,
  type CatalogDemandAnswer,
  type CatalogDemandKnown,
  type CatalogDemandOutcome,
  type CatalogDemandOutcomes,
  type CatalogFilesRetainReceipt,
  type CatalogHeldKinds,
  type CatalogPublication,
  type DirectoryCatalog,
  type DirectoryCatalogKinds,
  type HarnessState,
  LEGACY_CATALOG_INSTANCE,
  type ServerFrame,
} from "@otk/protocol";
import type { IndexStore } from "../index/store.ts";
import type { FrameSource } from "../ws/connections.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import { text } from "../ws/params.ts";
import { projectPath } from "./project-scan.ts";
import { readExecution } from "../requests/policies.ts";
import { capability } from "./session-capability.ts";
export { createCatalogCodecs } from "@otk/protocol";
type Kind = keyof DirectoryCatalogKinds & keyof CatalogChunkKinds;
export type CatalogPublicationAction = "publish" | "receipt-only" | "skip";

function shouldEmitCatalogKind(
  current: DirectoryCatalog | undefined,
  catalog: DirectoryCatalog,
  kind: Kind,
): boolean {
  const value = catalog.values[kind];
  const before = current?.values[kind];
  return value !== undefined &&
    value.value !== undefined &&
    (value.state === "ready" || value.transferState === "refreshing") &&
    !(current?.generation === catalog.generation &&
      before?.revision === value.revision &&
      before.state === value.state &&
      before.transferState === value.transferState);
}

function sameCatalogPublicationState(
  current: DirectoryCatalog,
  next: DirectoryCatalog,
): boolean {
  if (
    current.generation !== next.generation ||
    current.revision !== next.revision
  ) return false;
  const currentKeys = Object.keys(current.values) as Kind[];
  const nextKeys = Object.keys(next.values) as Kind[];
  if (currentKeys.length !== nextKeys.length) return false;
  for (const kind of nextKeys) {
    if (!Object.hasOwn(current.values, kind)) return false;
    const before = current.values[kind];
    const after = next.values[kind];
    if (
      before?.revision !== after?.revision ||
      before?.state !== after?.state ||
      before?.transferState !== after?.transferState ||
      (before?.value !== undefined) !== (after?.value !== undefined) ||
      before?.failure?.code !== after?.failure?.code ||
      before?.failure?.diagnosticID !== after?.failure?.diagnosticID
    ) return false;
  }
  return true;
}

/** Build an explicit retain acknowledgement for a files-only lease instead of fake digesting metadata. */
export function buildFilesRetainAcknowledgement(
  catalog: DirectoryCatalog,
  instance: string,
): CatalogFilesRetainReceipt {
  return {
    retained: "files",
    directory: catalog.directory,
    instance,
    generation: catalog.generation,
    revision: catalog.revision,
  };
}

/** Decide whether a watched catalog snapshot should publish frames, return receipt only, or be skipped as stale or duplicate. */
export function decideCatalogPublication(
  current: DirectoryCatalog | undefined,
  next: DirectoryCatalog,
  source: "initial" | "listener",
): CatalogPublicationAction {
  const emittable = (Object.keys(next.values) as Kind[]).some((kind) =>
    shouldEmitCatalogKind(current, next, kind)
  );
  if (current) {
    if (current.generation !== next.generation) {
      return source === "initial" ? "skip" : "publish";
    }
    if (next.revision < current.revision) return "skip";
    if (next.revision === current.revision) {
      if (sameCatalogPublicationState(current, next)) return "skip";
      if (source === "initial" && !emittable) return "skip";
    }
  }
  if (source === "listener") return "publish";
  return emittable ? "publish" : "receipt-only";
}

/** Decide how one demanded kind's settled read is answered. Only what the
 * client says can leave the value out, never what the stream has sent. */
export function catalogDemandOutcome<K extends Kind>(
  catalog: DirectoryCatalog,
  kind: K,
  { held, streamed }: CatalogDemandKnown,
  encode: (value: DirectoryCatalogKinds[K]) => CatalogChunkKinds[K][],
): CatalogDemandOutcome<K> | undefined {
  const value = catalog.values[kind];
  if (!value) return undefined;
  if (value.state === "unavailable" || value.value === undefined) {
    return {
      state: "failed",
      ...(value.failure ? { failure: value.failure } : {}),
    };
  }
  const own = held?.[kind];
  if (
    own?.generation === catalog.generation &&
    own.revision === catalog.revision
  ) return { state: "held" };
  if (streamed) return { state: "ready" };
  return { state: "value", items: encode(value.value) };
}

/** Answer a finished demand from the catalog its reads settled in. */
export function catalogDemandAnswer(
  catalog: DirectoryCatalog,
  instance: string,
  kinds: readonly (keyof DirectoryCatalogKinds)[],
  known: CatalogDemandKnown,
  codecs: CatalogCodecs,
  rows: number,
): CatalogDemandAnswer {
  const outcomes: Record<string, unknown> = {};
  const add = <K extends Kind>(kind: K) => {
    const codec = codecs[kind] as CatalogCodec<K> | undefined;
    if (!codec) throw new Error("Missing selected catalog codec");
    const outcome = catalogDemandOutcome(
      catalog,
      kind,
      known,
      (value) => {
        const items: CatalogChunkKinds[K][] = [];
        for (const chunk of codec.chunks(value, rows)) {
          for (const item of chunk) items.push(item);
        }
        return items;
      },
    );
    if (outcome) outcomes[kind] = outcome;
  };
  for (const kind of kinds) add(kind as Kind);
  return {
    directory: catalog.directory,
    instance,
    generation: catalog.generation,
    revision: catalog.revision,
    paths: catalog.paths,
    offered: Object.keys(catalog.values) as (keyof DirectoryCatalogKinds)[],
    outcomes: outcomes as CatalogDemandOutcomes,
  };
}

/** Read what a client says it holds; absent from older clients. */
export function catalogHeldKinds(value: unknown): CatalogHeldKinds {
  if (value === undefined) return {};
  const entries = value && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value as Record<string, Record<string, unknown> | null>)
    : undefined;
  if (
    !entries ||
    entries.some(([, held]) =>
      typeof held?.generation !== "string" ||
      !Number.isSafeInteger(held.revision)
    )
  ) throw new HarnessError("params", "Expected held catalog revisions");
  return Object.fromEntries(
    entries.map(([kind, held]) => [kind, {
      generation: held!.generation as string,
      revision: held!.revision as number,
    }]),
  ) as CatalogHeldKinds;
}

/** Feature-owned wire projection; acquisition remains the harness's directory owner. */
export function registerCatalogs(
  rpc: RpcRegistry,
  harness: Harness,
  codecs: CatalogCodecs,
  rows: number,
  index?: IndexStore,
): FrameSource | undefined {
  // Legacy peers use the selected session or directory placement. A scoped
  // lease keeps its captured target even if the socket changes selection.
  const targetFor = (
    ctx: RpcContext,
    { directory, placement, instance }: ReturnType<typeof location>,
  ) => {
    if (instance !== undefined) return ctx.instanceTarget(instance);
    const view = ctx.request?.view?.();
    const id = view?.selected;
    if (
      !placement && id &&
      (ctx.sessionMetadata?.(id)?.directory ?? view?.directory) === directory
    ) return ctx.sessionTarget(id);
    return ctx.placedTarget({ directory });
  };
  const location = (p: Record<string, unknown>) => {
    const instance = text(p, "instance", true);
    if (
      p.placement !== undefined &&
      (p.placement !== true || instance !== undefined)
    ) {
      throw new HarnessError("params", "Expected one catalog target selector");
    }
    return {
      directory: projectPath(text(p, "directory")!),
      instance,
      placement: p.placement as true | undefined,
    };
  };
  const kinds = (value: unknown): (keyof DirectoryCatalogKinds)[] => {
    if (
      !Array.isArray(value) ||
      value.some((kind) =>
        typeof kind !== "string" || !Object.hasOwn(codecs, kind)
      )
    ) {
      throw new HarnessError("params", "Expected selected catalog kinds");
    }
    return [...new Set(value)] as (keyof DirectoryCatalogKinds)[];
  };
  rpc.register("catalogs.watch", {
    legacyCapability: "catalogs",
    execution: {
      kind: "lease",
      foreground: true,
      lifetime: "request",
      scope: (p: { directory: string }) => ({ directory: p.directory }),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    params: (p) => ({
      ...location(p),
      files: (p as { files?: unknown }).files === true
        ? true as const
        : undefined,
    }),
    async handler(ctx, location) {
      const { directory, files } = location;
      const request = ctx.request;
      if (!request || request.signal.aborted || !request.publish) {
        throw new HarnessError(
          "request",
          "Catalog watch requires a live connection",
        );
      }
      const target = targetFor(ctx, location);
      const port = capability(target, "catalogs");
      // Each instance port owns its path-keyed acquisition; publish the same
      // pair on metadata/chunks so equal paths cannot alias on the wire.
      const instance = target.sessionAdmission?.instanceID ??
        LEGACY_CATALOG_INSTANCE;
      const publish = request.publish;
      let current: DirectoryCatalog | undefined;
      const versions = new Map<Kind, number>();
      const emitKind = <K extends Kind>(catalog: DirectoryCatalog, kind: K) => {
        const value = catalog.values[kind];
        if (
          !value || value.value === undefined ||
          !shouldEmitCatalogKind(current, catalog, kind)
        ) return;
        const codec = codecs[kind] as CatalogCodec<K> | undefined;
        if (!codec) throw new Error("Missing selected catalog codec");
        const transfer = crypto.randomUUID(),
          iterator = codec.chunks(value.value, rows)[Symbol.iterator]();
        let part = 0, chunk = iterator.next();
        while (!chunk.done) {
          const next = iterator.next();
          publish(
            {
              t: "catalog.chunk",
              directory,
              instance,
              generation: catalog.generation,
              revision: catalog.revision,
              transfer,
              ...(value.transferState ? { state: value.transferState } : {}),
              kind,
              part: part++,
              last: !!next.done,
              items: chunk.value,
            } as ServerFrame,
          );
          chunk = next;
        }
      };
      const metadata = (catalog: DirectoryCatalog): CatalogPublication => ({
        ...catalog,
        instance,
        values: Object.fromEntries(
          Object.entries(catalog.values).map(([kind, value]) => {
            const before = current?.values[kind as Kind];
            if (
              current?.generation !== catalog.generation ||
              before?.revision !== value.revision ||
              before?.state !== value.state ||
              before?.transferState !== value.transferState
            ) versions.set(kind as Kind, catalog.revision);
            return [kind, {
              state: value.state === "ready" &&
                  !(current?.generation === catalog.generation &&
                    current.values[kind as Kind]?.revision === value.revision &&
                    current.values[kind as Kind]?.state === "ready")
                ? "digesting"
                : value.state,
              revision: versions.get(kind as Kind) ?? catalog.revision,
              ...(value.failure ? { failure: value.failure } : {}),
            }];
          }),
        ),
      });
      // A files-only lease retains observation; the ordinary subscription still
      // owns publication, so borrowers never receive two copies of the catalog.
      if (files) {
        return buildFilesRetainAcknowledgement(
          await port.watch(directory, () => {}, request.signal, files),
          instance,
        );
      }
      const publishCatalog = (
        catalog: DirectoryCatalog,
      ): CatalogPublication => {
        const snapshot = metadata(catalog);
        publish({ t: "catalog.snapshot", catalog: snapshot });
        for (const kind of Object.keys(catalog.values) as Kind[]) {
          emitKind(catalog, kind);
        }
        current = catalog;
        return snapshot;
      };
      const value = await port.watch(directory, (catalog) => {
        if (
          request.signal.aborted || target.sessionAdmission?.active() === false
        ) return;
        if (decideCatalogPublication(current, catalog, "listener") === "skip") {
          return;
        }
        publishCatalog(catalog);
      }, request.signal);
      if (
        request.signal.aborted || target.sessionAdmission?.active() === false
      ) {
        return metadata(current ?? value);
      }
      const action = decideCatalogPublication(current, value, "initial");
      if (action === "publish") return publishCatalog(value);
      if (action === "skip") return metadata(current!);
      const receipt = metadata(value);
      current = value;
      return receipt;
    },
  });
  rpc.register("catalogs.demand", {
    legacyCapability: "catalogs",
    execution: readExecution((p: { directory: string }) => ({
      directory: p.directory,
    }), true),
    params: (
      p,
    ): CatalogDemand & CatalogDemandKnown & ReturnType<typeof location> => {
      const intent = text(p, "intent");
      if (intent !== "warm" && intent !== "consumer") {
        throw new HarnessError("params", "Expected catalog demand intent");
      }
      return {
        ...location(p),
        kinds: kinds(p.kinds),
        intent,
        held: catalogHeldKinds(p.held),
        streamed: p.streamed === true ? true as const : undefined,
      };
    },
    handler: async (ctx, p) => {
      const target = targetFor(ctx, p);
      const port = capability(target, "catalogs");
      const demand = { kinds: p.kinds, intent: p.intent };
      const signal = ctx.execution?.signal;
      if (!port.answer) {
        await port.demand(p.directory, demand, signal);
        return null;
      }
      return catalogDemandAnswer(
        await port.answer(p.directory, demand, signal),
        target.sessionAdmission?.instanceID ?? LEGACY_CATALOG_INSTANCE,
        p.kinds,
        p,
        codecs,
        rows,
      );
    },
  });
  rpc.register("catalogs.refresh", {
    legacyCapability: "catalogs",
    execution: readExecution((p: { directory: string }) => ({
      directory: p.directory,
    }), true),
    params: (p) => ({
      ...location(p),
      kinds: p.kinds === undefined ? undefined : kinds(p.kinds),
    }),
    handler: async (ctx, p) => {
      await capability(targetFor(ctx, p), "catalogs")
        .refresh(
          p.directory,
          ctx.execution?.signal,
          p.kinds,
        );
      return null;
    },
  });
  const { instances, ownership } = rpc.context.sessionReads;
  if (
    index && instances && ownership &&
    [...instances.values()].some(({ harness }) => harness.warmSelectedModels)
  ) {
    return selectedModelWarmSource(
      index,
      (id, directory) => {
        const instance = instances.get(ownership.get(id) ?? "");
        if (instance?.publication().active()) {
          return instance.harness.warmSelectedModels?.(id, directory);
        }
      },
      (id) => ownership.get(id),
    );
  }
  if (
    index && !instances && harness.capabilities.catalogs &&
    harness.warmSelectedModels
  ) {
    return selectedModelWarmSource(
      index,
      (id, directory) => harness.warmSelectedModels!(id, directory),
    );
  }
}

/** Retain model acquisition without wire publication or first-page credit. */
export function selectedModelWarmSource(
  index: IndexStore,
  warm: NonNullable<Harness["warmSelectedModels"]>,
  owner?: (id: string) => string | undefined,
): FrameSource {
  type Update = () => void;
  const selected = new Map<string, Set<Update>>();
  let connected = false, closed = false;
  const connectedOwners = new Set<string>();
  const listen = () => () => {};
  const refresh = (id: string) => {
    for (const update of selected.get(id) ?? []) update();
  };
  const refreshAll = () => {
    for (const id of selected.keys()) refresh(id);
  };
  const stops = [
    index.observe((entry, previous) => {
      if (
        entry.directory !== previous?.directory ||
        !!entry.deleted !== !!previous?.deleted
      ) refresh(entry.id);
    }),
    index.observeDeparture(refresh),
    index.listen((frame) => {
      // Replacement snapshots may omit a selected row without explicit removal.
      if (frame.t === "index.snapshot") refreshAll();
    }),
  ];
  return {
    listen,
    connection(state: HarnessState) {
      if (owner || closed || connected === (state === "connected")) return;
      connected = state === "connected";
      refreshAll();
    },
    instanceConnection(instance: string, state: HarnessState) {
      if (
        !owner || closed ||
        connectedOwners.has(instance) === (state === "connected")
      ) return;
      if (state === "connected") connectedOwners.add(instance);
      else connectedOwners.delete(instance);
      for (const id of selected.keys()) {
        if (owner(id) === instance) refresh(id);
      }
    },
    close() {
      closed = true;
      refreshAll();
      selected.clear();
      for (const stop of stops) stop();
    },
    open(view) {
      let id: string | undefined, directory: string | undefined;
      let release: (() => void) | undefined, detached = false;
      const update = () => {
        const entry = !closed && id &&
            (owner ? connectedOwners.has(owner(id) ?? "") : connected)
          ? index.snapshotEntry(id)
          : undefined;
        const next = entry?.deleted ? undefined : entry?.directory;
        if (directory === next) return;
        release?.();
        directory = next;
        release = id && next ? warm(id, next) : undefined;
      };
      const unwatch = () => {
        if (id === undefined) return;
        const watchers = selected.get(id);
        watchers?.delete(update);
        if (watchers?.size === 0) selected.delete(id);
        id = undefined;
        update();
      };
      return {
        listen,
        viewChanged() {
          if (closed || detached) return;
          const next = view().selected;
          if (id !== next) {
            unwatch();
            id = next;
            if (id) {
              let watchers = selected.get(id);
              if (!watchers) selected.set(id, watchers = new Set());
              watchers.add(update);
            }
          }
          update();
        },
        close() {
          detached = true;
          unwatch();
        },
      };
    },
  };
}
