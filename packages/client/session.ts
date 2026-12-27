// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContentSession,
  type IndexEntry,
  isSessionID,
  type ModelCatalog,
  type ServerFrame,
} from "@otk/protocol";
import type { SidecarConnection } from "./connection.ts";
import type { IndexChanges } from "./index.ts";
import type { DirectoryCatalogLease } from "./directory-catalogs.ts";
import type { FrecencyCatalogLease } from "./frecency-catalogs.ts";
import type { ClientEnvironment } from "./environment.ts";
import {
  type CatalogBinding,
  createCatalogBinding,
} from "./catalog-resource.ts";
import { createState, type StateFactory } from "./state.ts";
import { emptyContent } from "./reduce.ts";
import {
  createModelCatalog,
  type ModelCatalogConnection,
  type ModelCatalogOwner,
} from "./model-catalog.ts";
import { createSessionUsage, type SessionUsageOwner } from "./session-usage.ts";
import {
  type BodyTarget,
  createTranscripts,
  type TranscriptDemand,
  type TranscriptsOwner,
} from "./transcripts.ts";
import type {
  ToolPart,
  TranscriptOwner,
  TranscriptState,
} from "./transcript.ts";
export type { ToolCompletionSource, ToolPart } from "./transcript.ts";

export interface Selection {
  sidecarId: string;
  sessionID: string;
  rootID?: string;
  /** An authoritative tombstone admits orientation metadata, never bodies. */
  metadataOnly?: true;
  /** The accepted route already has task ownership proof, even before the replica. */
  taskMember?: true;
}
/** An open route admits bodies unless it carries an authoritative tombstone. */
function canSelectSessionBody(
  selected: Selection | undefined,
  data: IndexEntry | undefined,
): selected is Selection {
  return !!selected && !selected.metadataOnly && !data?.deleted;
}

export function route(hash: string): Selection | undefined {
  const parts = hash.match(/^#\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/);
  if (!parts) return;
  try {
    const sessionID = decodeURIComponent(parts[3] || parts[2]);
    const rootID = parts[3] ? decodeURIComponent(parts[2]) : undefined;
    if (
      !isSessionID(sessionID) || (rootID !== undefined && !isSessionID(rootID))
    ) return;
    return {
      sidecarId: decodeURIComponent(parts[1]),
      sessionID,
      ...(rootID ? { rootID } : {}),
    };
  } catch {
    return;
  }
}
export function hashFor(selection: Selection): string {
  return `#/${encodeURIComponent(selection.sidecarId)}/${
    selection.rootID ? encodeURIComponent(selection.rootID) + "/" : ""
  }${encodeURIComponent(selection.sessionID)}`;
}

/** Ancestry can change the route; only the server and session name the pane. */
export function sameSessionIdentity(
  shown: Selection | undefined,
  requested: Selection,
): boolean {
  return shown?.sidecarId === requested.sidecarId &&
    shown.sessionID === requested.sessionID;
}

/** Key a session's directory catalog lease by both owner instance and directory. */
export function sessionCatalogLeaseKey(
  entry: Pick<IndexEntry, "directory" | "owner"> | undefined,
): string | undefined {
  if (!entry?.directory) return undefined;
  return JSON.stringify([entry.owner ?? "", entry.directory]);
}

/** Key a session's catalog binding by acquisition state, owner instance, and
 * directory so an unacquired pre-welcome fallback never locks out post-welcome
 * directory catalog binding. */
export function sessionCatalogBindingKey(
  acquired: boolean,
  entry: Pick<IndexEntry, "directory" | "owner"> | undefined,
): string | undefined {
  const lease = sessionCatalogLeaseKey(entry);
  return lease === undefined ? undefined : JSON.stringify([acquired, lease]);
}

export type SessionState =
  & Pick<
    TranscriptState,
    | "view"
    | "catalogReady"
    | "deleted"
    | "selection"
    | "info"
    | "clock"
    | "latestPrompt"
    | "content"
    | "loading"
    | "paging"
    | "exhausted"
    | "continuity"
    | "error"
  >
  & { presence?: TranscriptState["presence"] };
export interface ClientSession {
  state: SessionState;
  readonly models: ModelCatalogOwner | undefined;
  readonly directoryCatalog: DirectoryCatalogLease | undefined;
  readonly frecencyCatalog: FrecencyCatalogLease | undefined;
  readonly usage: SessionUsageOwner;
  readonly transcripts: TranscriptsOwner;
  readonly transcript: TranscriptOwner | undefined;
  subscribe(listener: (state: SessionState) => void): () => void;
  onToolCompleted(
    selection: Selection,
    listener: (part: ToolPart) => void,
  ): () => void;
  open(selection?: Selection): void;
  created(sidecarId: string, receipt: ContentSession): void;
  demand(value: TranscriptDemand): void;
  refetch(): Promise<void>;
  receive(sidecarId: string, frame: ServerFrame): void;
  removeServer(sidecarId: string): void;
  older(): Promise<void>;
  latestPrompt(): TranscriptState["latestPrompt"];
  stop(): void;
}
/** The selected session is a facade over the canonical collection, never a body cache. */
export function createSession(
  connection: (id: string) => SidecarConnection,
  entry: (sidecarId: string, id: string) => IndexEntry | undefined,
  factory: StateFactory = createState,
  catalogConnection?: (selection: Selection) => ModelCatalogConnection,
  // Retain the old positional slot for callers; the index no longer gates selection.
  _waitForIndex = false,
  metadataChanges?: (server: string) => IndexChanges | undefined,
  catalogs?: (
    target: Selection,
    directory: string,
  ) =>
    | { directory: DirectoryCatalogLease; frecency: FrecencyCatalogLease }
    | undefined,
  entities?: (server: string) => import("./entity-state.ts").EntityStateStore,
  disclosures?: import("./disclosure.ts").Disclosures,
  retireTranscriptScope?: (scope: string) => void,
  reportOperation?: import("./failure-features.ts").OperationReportPort,
  localCache?: (
    server: string,
  ) => import("./local-cache.ts").LocalCache | undefined,
  onSessionOwner?: (target: BodyTarget, owner: string) => void,
  projectReleased?: Parameters<typeof createTranscripts>[0]["projectReleased"],
  retainEntry?: Parameters<typeof createTranscripts>[0]["retainEntry"],
  /** Timers and clock for every transcript; the browser page by default. */
  environment?: ClientEnvironment,
): ClientSession {
  const store = factory<SessionState>({
    content: emptyContent(),
    presence: "unknown",
    loading: false,
    paging: false,
    exhausted: false,
    continuity: "ready",
    view: "content",
  });
  const usage = createSessionUsage(
    connection,
    factory,
    (t) => entry(t.sidecarId, t.sessionID),
    reportOperation,
  );
  const transcripts = createTranscripts({
    connection,
    entry,
    factory,
    changes: metadataChanges,
    entities,
    disclosures,
    retireScope: retireTranscriptScope,
    reportOperation,
    localCache,
    onSessionOwner,
    projectReleased,
    retainEntry,
    environment,
  });
  let selected: Selection | undefined, resource: TranscriptOwner | undefined;
  let release: (() => void) | undefined,
    models: CatalogBinding<ModelCatalog> | undefined;
  let catalog: ReturnType<NonNullable<typeof catalogs>>,
    catalogKey: string | undefined;
  const catalogClock = factory({ revision: 0 });
  const bumpCatalog = () =>
    catalogClock.update((draft) => {
      draft.revision++;
    });
  const releaseCatalog = () => {
    catalog?.directory.release();
    catalog?.frecency.release();
    catalog = undefined;
    catalogKey = undefined;
  };
  let external: TranscriptDemand | undefined, version = 0, stopped = false;
  /** The session's own record names its folder and owner until the index does. */
  const place = (data: IndexEntry | undefined) => {
    const info = resource?.state.info;
    return data ?? (info?.id === selected?.sessionID ? info : undefined);
  };
  let boundPlace: string | undefined;
  /** Messages can deliver the folder after the session was bound without it. */
  const observe = () => {
    sync();
    const data = selected && entry(selected.sidecarId, selected.sessionID);
    if (sessionCatalogLeaseKey(place(data)) !== boundPlace) bind();
  };
  const sync = () => {
    const data = selected && entry(selected.sidecarId, selected.sessionID);
    const deleted = data?.deleted;
    const ready = canSelectSessionBody(selected, data);
    store.update((draft) => {
      draft.selection = selected;
      draft.catalogReady = !selected || ready;
      draft.view = deleted ? "deleted" : "content";
      draft.deleted = deleted ? data : undefined;
      if (deleted) {
        draft.presence = "unknown";
        draft.info = {
          id: data.id,
          directory: data.directory,
          projectID: data.projectID,
          title: data.title,
          parentID: data.parentID,
          archived: data.archived,
          time: { created: data.timeCreated, updated: data.timeUpdated },
        } as ContentSession;
        draft.content = emptyContent();
        draft.loading = false;
        draft.paging = false;
        draft.exhausted = true;
        draft.continuity = "ready";
        draft.clock = undefined;
        draft.latestPrompt = undefined;
        draft.error = undefined;
      } else if (resource && ready) {
        const value = resource.state;
        draft.presence = value.presence;
        draft.info = value.info;
        draft.clock = value.clock;
        draft.latestPrompt = value.latestPrompt;
        draft.content = value.content;
        draft.loading = value.loading;
        draft.paging = value.paging;
        draft.exhausted = value.exhausted;
        draft.continuity = value.continuity;
        draft.error = value.error;
      } else {
        draft.presence = "unknown";
        draft.info = undefined;
        draft.clock = undefined;
        draft.latestPrompt = undefined;
        draft.content = emptyContent();
        draft.loading = !!selected;
        draft.paging = false;
        draft.exhausted = false;
        draft.continuity = selected ? "loading" : "ready";
        draft.error = undefined;
      }
    });
    if (deleted && selected) {
      connection(selected.sidecarId).firstPage?.(selected.sessionID)();
    }
  };
  const bind = () => {
    if (stopped) return;
    const selection = selected;
    const data = selection && entry(selection.sidecarId, selection.sessionID);
    const ready = canSelectSessionBody(selection, data);
    if (!ready) {
      const hadModels = !!models || !!catalog;
      models?.dispose();
      models = undefined;
      releaseCatalog();
      if (hadModels) bumpCatalog();
    }
    const value = external
      ? {
        ...external,
        sessions: selection?.metadataOnly ? [] : external.sessions,
        selected: ready ? external.selected : undefined,
      }
      : {
        scope: selection
          ? {
            sidecarId: selection.sidecarId,
            directory: data?.directory ?? `session:${selection.sessionID}`,
          }
          : undefined,
        sessions: ready ? [selection] : [],
        selected: ready ? selection : undefined,
      };
    transcripts.setDemand(value);
    const next = selection ? transcripts.get(selection) : undefined;
    if (next !== resource) {
      release?.();
      resource?.selected(false);
      resource = next;
      release = resource?.subscribe(observe);
    }
    resource?.selected(ready);
    // Demand above can have painted a saved transcript with its own facts.
    const home = place(data);
    boundPlace = sessionCatalogLeaseKey(home);
    let folderChanged = false;
    if (ready && home?.directory) {
      const desiredKey = sessionCatalogBindingKey(!!catalogs, home);
      if (desiredKey !== catalogKey) {
        if (catalog) {
          releaseCatalog();
          catalog = catalogs?.(selection, home.directory);
          catalogKey = sessionCatalogBindingKey(!!catalog, home);
          folderChanged = true;
        } else {
          const nextCatalog = catalogs?.(selection, home.directory);
          const nextKey = sessionCatalogBindingKey(!!nextCatalog, home);
          if (nextKey !== catalogKey) {
            catalog = nextCatalog;
            catalogKey = nextKey;
            folderChanged = true;
          }
        }
      }
    }
    if (ready && (!models || folderChanged)) {
      const target = selection, sidecar = connection(target.sidecarId);
      models ??= createCatalogBinding<ModelCatalog>(factory);
      models.bind(
        catalog?.directory.view("models") ?? createModelCatalog({
          connection: () =>
            catalogConnection?.(target) ??
              {
                key: version,
                connected: sidecar.supports("models"),
                available: sidecar.supports("models"),
              },
          load: async (signal) => {
            // Speculative catalogs cannot occupy native I/O ahead of the captured
            // selection's essential first attempt. A failed attempt also releases it.
            signal.throwIfAborted();
            const initial = transcripts.get(target);
            if (initial?.state.loading) {
              await new Promise<void>((resolve, reject) => {
                let release = () => {};
                const cleanup = () => {
                  release();
                  signal.removeEventListener("abort", abort);
                };
                const abort = () => {
                  cleanup();
                  reject(signal.reason);
                };
                const check = () => {
                  if (!initial.state.loading) {
                    cleanup();
                    resolve();
                  }
                };
                release = initial.subscribe(check);
                signal.addEventListener("abort", abort, { once: true });
                if (signal.aborted) abort();
                else check();
              });
            }
            signal.throwIfAborted();
            return await sidecar.rpc.call(
              "models.list",
              { sessionID: target.sessionID },
              signal,
            );
          },
          factory,
        }),
      );
      models.connect();
      if (catalog) {
        void catalog.directory.warm(["models"]).catch(() => {});
      }
      bumpCatalog();
    }
    sync();
  };
  const open = (value?: Selection) => {
    if (stopped) return;
    if (
      value?.sidecarId === selected?.sidecarId &&
      value?.sessionID === selected?.sessionID
    ) {
      // Route orientation can change after hierarchy acquisition without a new
      // transcript identity. Keep navigation's accepted selection authoritative,
      // but do not release/reacquire the same session's bodies or catalogs.
      if (value?.metadataOnly !== selected?.metadataOnly) {
        selected = value;
        if (external) external = { ...external, selected: value };
        bind();
      } else if (
        value?.rootID !== selected?.rootID ||
        value?.taskMember !== selected?.taskMember
      ) {
        selected = value;
        if (external) external = { ...external, selected: value };
        sync();
      }
      return;
    }
    release?.();
    resource?.selected(false);
    release = undefined;
    resource = undefined;
    const hadModels = !!models || !!catalog;
    models?.dispose();
    models = undefined;
    releaseCatalog();
    if (hadModels) bumpCatalog();
    selected = value;
    // The shell replaces scope demand through its binding; standalone consumers use a selected scope.
    if (external) external = { ...external, selected: value };
    bind();
  };
  return {
    state: store.state,
    created: transcripts.created,
    usage,
    transcripts,
    get transcript() {
      return resource;
    },
    get models() {
      void store.state.selection;
      void catalogClock.state.revision;
      return models;
    },
    get directoryCatalog() {
      void store.state.selection;
      void catalogClock.state.revision;
      return catalog?.directory;
    },
    get frecencyCatalog() {
      void store.state.selection;
      void catalogClock.state.revision;
      return catalog?.frecency;
    },
    subscribe: store.subscribe,
    onToolCompleted: (target, listener) =>
      resource?.onToolCompleted(target, listener) ?? (() => {}),
    open,
    demand(value) {
      external = value;
      bind();
    },
    refetch: () => resource?.refetch() ?? Promise.resolve(),
    older: () => resource?.older() ?? Promise.resolve(),
    latestPrompt: () => resource?.latestPrompt(),
    receive(server, frame) {
      if (stopped) return;
      usage.receive(server, frame);
      if (frame.t === "welcome") {
        if (selected?.sidecarId === server) version++;
      }
      transcripts.receive(server, frame, true);
      if (frame.t === "welcome") bind();
      if (frame.t === "index.snapshot" || frame.t === "index.patch") {
        const reduced = metadataChanges?.(server);
        const changes = reduced?.revision === frame.rev ? reduced : undefined;
        const catalogChanged = selected?.sidecarId === server &&
          sessionCatalogBindingKey(
              !!catalogs,
              entry(selected.sidecarId, selected.sessionID),
            ) !==
            catalogKey;
        if (!changes || changes.structural || catalogChanged) bind();
        else if (
          selected?.sidecarId === server &&
          changes.ids.includes(selected.sessionID)
        ) sync();
      }
      if (
        selected?.sidecarId === server &&
        (frame.t === "welcome" || frame.t === "bootstrap.complete")
      ) {
        models?.connect();
        // Borrowed directory views own their native invalidations. Only the
        // standalone catalog created here is refreshed by this facade.
        if (frame.t === "bootstrap.complete" && !catalog) {
          void models?.refresh();
        }
      }
    },
    removeServer(server) {
      usage.removeServer(server);
      if (selected?.sidecarId === server) open();
      transcripts.removeServer(server);
    },
    stop() {
      if (stopped) return;
      open();
      stopped = true;
      release?.();
      models?.dispose();
      transcripts.stop();
      usage.stop();
    },
  };
}
