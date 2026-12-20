// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ServerFrame,
  SessionListInput,
  SessionListPage,
  SessionStructure,
} from "@otk/protocol";
import type { Rpc } from "./rpc.ts";
import type { ClientIntent } from "./requests.ts";
import {
  projectSessionHierarchy,
  randomID,
  SESSION_LIST_SIZE,
  sessionListKey,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import { createProgress } from "./progress.ts";
import type { ReadState } from "./collection-state.ts";
import { actionFeedback, errorFeedback } from "./failure-features.ts";
import type { CachedProject } from "./local-cache.ts";
import { isNonRetryableAuthFailure, RequestFailure } from "./failures.ts";
import { reconcileKeyed } from "./reconcile-keyed.ts";

export interface SessionListsCachePort {
  cached(directory: string): CachedProject | undefined;
  save?(directory: string, items: readonly SessionStructure[]): void;
}

/** Combine cached recentSessions and taskSessions into deduplicated preview rows. */
export function cachedProjectSessionRows(
  cached: CachedProject | undefined,
  directory: string,
): SessionStructure[] {
  if (!cached) return [];
  const rows = new Map<string, SessionStructure>();
  for (const row of cached.recentSessions) rows.set(row.id, row);
  if (cached.taskSessions) {
    for (const list of Object.values(cached.taskSessions)) {
      for (const row of list) {
        if (!rows.has(row.id)) rows.set(row.id, row);
      }
    }
  }
  const all = [...rows.values()];
  const missingHierarchy = all.some((row) => !row.hierarchy);
  const synthesized = missingHierarchy
    ? projectSessionHierarchy(
      all.map((row) => ({
        id: row.id,
        directory: row.directory,
        parentID: row.parentID,
      })),
      cached.tasks,
    )
    : undefined;
  const scoped = directory === cached.directory
    ? all
    : all.filter((row) => row.directory === directory);
  return synthesized
    ? scoped.map((row) =>
      row.hierarchy ? row : { ...row, hierarchy: synthesized.get(row.id) }
    )
    : scoped;
}

/** Whether an in-flight or queued session list read is a background revalidation
 * of already-rendered cached or last-good rows (never a cold empty load or
 * explicit scroll-tail paging). */
export function isSessionListBackgroundRefresh(list: {
  covered?: boolean;
  dirty?: boolean;
  seeded?: boolean;
  items: readonly SessionStructure[];
  readout: ReadState<SessionStructure[]>;
  replacement?: unknown;
  pending?: { before?: string };
}): boolean {
  if (list.readout.tag !== "loading" && !list.dirty) return false;
  if (list.pending?.before && !list.replacement) return false;
  return !!list.covered || (!!list.seeded && list.items.length > 0);
}

function isSessionListAuthUnavailable(readout: ReadState<SessionStructure[]>) {
  return readout.tag === "failed" &&
    readout.cause.failure?.value.code === "provider-auth";
}

export function createSessionLists(
  rpc: Rpc,
  epoch: () => number,
  factory: StateFactory = createState,
  cache?: SessionListsCachePort,
) {
  const store = factory({ revision: 0 });
  const progress = createProgress(factory);
  type List = {
    input: SessionListInput;
    items: SessionStructure[];
    structures: SessionStructure[];
    older: string | null;
    readout: ReadState<SessionStructure[]>;
    readonly ready: boolean;
    readonly loading: boolean;
    active: boolean;
    revision: number;
    generation?: string;
    visible?: readonly string[];
    order?: () => readonly string[];
    dirty?: boolean;
    terminalAuthFailure?: boolean;
    covered?: boolean;
    seeded?: boolean;
    retained: Map<string, SessionStructure>;
    started: number;
    replacement?: {
      items: SessionStructure[];
      older: string | null;
      generation?: string;
      goal: number;
    };
    pending?: {
      intent: ClientIntent;
      epoch: number;
      abort: AbortController;
      before?: string;
      revision: number;
      chunks?: SessionStructure[];
    };
  };
  const lists = new Map<string, List>();
  const projections = new WeakMap<List, {
    source: SessionStructure[];
    context: readonly (SessionStructure & { retained?: boolean })[];
    value: SessionStructure[];
  }>();
  let stopped = false;
  const changed = () =>
    store.update((draft) => {
      draft.revision++;
    });
  const failRead = (
    list: List,
    pending: NonNullable<List["pending"]>,
    error: unknown,
  ) => {
    if (isNonRetryableAuthFailure(error)) {
      list.terminalAuthFailure = true;
      list.dirty = false;
    }
    const failure = {
      tag: "failed" as const,
      value: list.readout.value,
      cause: {
        ...(actionFeedback(error) ?? errorFeedback("Sessions unavailable")!),
        action: {
          label: "Retry",
          run: () => {
            if (list.active && list.readout === failure) {
              read(list, false, { before: pending.before });
            }
          },
        },
      },
    };
    list.pending = undefined;
    list.readout = failure;
    progress.reset(sessionListKey(list.input));
    changed();
  };
  const apply = (list: List, page: SessionListPage) => {
    const pending = list.pending;
    if (
      !pending || page.load.id !== pending.intent.key ||
      page.load.revision <= pending.revision ||
      page.load.boundary.kind !== "page" ||
      page.load.boundary.before !== pending.before ||
      page.load.boundary.limit !== (list.input.limit ?? SESSION_LIST_SIZE) ||
      page.load.scope.kind !== "project-sessions" ||
      page.load.scope.directory !== list.input.directory ||
      (page.load.scope.query ?? "") !== (list.input.query ?? "") ||
      page.load.scope.parentID !== list.input.parentID
    ) return;
    // An auth refusal identifies the request, not a source generation.
    if (page.incomplete === "provider-auth") {
      failRead(
        list,
        pending,
        new RequestFailure({
          code: page.incomplete,
          retry: "none",
          diagnosticID: randomID(),
          facts: { reason: "Sign in to provider in Settings > Providers" },
        }),
      );
      return;
    }
    const expected = list.replacement?.generation ??
      (pending.before ? list.generation : undefined);
    if (
      expected && expected !== page.load.generation &&
      page.load.generation !== "pending"
    ) return;
    pending.revision = page.load.revision;
    if (
      page.load.state === "loading" &&
      isSessionListAuthUnavailable(list.readout)
    ) return;
    progress.receive(sessionListKey(list.input), {
      generation: pending.intent.key,
      phase: page.load.state === "complete" ? "ready" : "reading",
      eligible: null,
      completed: page.items.length,
      queued: 0,
      chunks: page.load.revision,
      messages: 0,
      activeMs: 0,
      started: list.started,
      advanced: page.items.length ? Date.now() : list.started,
      wait: "waiting for native data",
    });
    const revision = list.revision;
    const replacing = !!list.replacement;
    if (page.load.state === "loading" && !page.items.length) {
      changed();
      return;
    }
    if (list.replacement) {
      if (page.load.state !== "complete") return;
      const replacement = list.replacement;
      replacement.generation = page.load.generation;
      replacement.items = pending.before
        ? [...replacement.items, ...page.items]
        : page.items;
      replacement.older = page.older;
      if (replacement.items.length < replacement.goal && replacement.older) {
        return;
      }
      page = { ...page, items: replacement.items };
      list.replacement = undefined;
    }
    list.generation = page.load.generation;
    const values = new Map(
      (pending.before && !replacing ? list.items : []).map((
        item,
      ) => [item.id, item]),
    );
    for (const item of page.items) values.set(item.id, item);
    list.items = reconcileKeyed(
      list.items,
      [...values.values()],
      (row) => row.id,
    );
    const previousStructures = list.structures;
    list.structures = list.items;
    list.older = page.older;
    list.readout = {
      tag: page.load.state !== "complete"
        ? "loading"
        : list.items.length
        ? "ready"
        : "empty",
      value: list.items,
    };
    if (page.load.state === "complete") {
      list.terminalAuthFailure = false;
      list.covered = true;
      list.seeded = false;
      if (
        (list.input.query ?? "") === "" && list.input.parentID == null
      ) {
        cache?.save?.(list.input.directory, list.items);
      }
    }
    changed();
    const acquired = list.items;
    const answered = list.readout;
    const entries = new Map(acquired.map((item) => [item.id, item]));
    const seen = new Set(entries.keys());
    const rows = entries.values();
    const active = () =>
      list.active && !stopped &&
      !pending.abort.signal.aborted && list.revision === revision &&
      list.items === acquired;
    const context = async (parent?: string): Promise<void> => {
      for (;;) {
        if (!active()) return;
        if (!parent) {
          const next = rows.next();
          if (next.done) break;
          parent = next.value.parentID;
          if (!parent || seen.has(parent)) {
            parent = undefined;
            continue;
          }
        }
        const sessionID = parent;
        try {
          const info = await rpc.call(
            "session.get",
            { sessionID },
            pending.abort.signal,
          );
          if (!active()) return;
          entries.set(sessionID, {
            id: info.id,
            directory: info.directory,
            parentID: info.parentID,
            title: info.title,
            timeCreated: info.time.created,
            hierarchy: info.hierarchy,
          });
          seen.add(sessionID);
        } catch (error) {
          if (!active() || list.readout.tag === "failed") return;
          const failure = {
            tag: "failed" as const,
            value: answered.value,
            cause: {
              ...(actionFeedback(error) ??
                errorFeedback("Session ancestry unavailable")!),
              action: {
                label: "Retry",
                run: async () => {
                  if (!active() || list.readout !== failure) return;
                  list.readout = { tag: "loading", value: answered.value };
                  changed();
                  await context(sessionID);
                  if (!active() || list.readout.tag !== "loading") return;
                  list.readout = answered;
                  changed();
                },
              },
            },
          };
          list.readout = failure;
          changed();
          return;
        }
        parent = undefined;
      }
      if (entries.size !== list.items.length) {
        const next = reconcileKeyed(
          previousStructures,
          [...entries.values()],
          (row) => row.id,
        );
        if (list.structures !== next) {
          list.structures = next;
          changed();
        }
      }
    };
    if (page.load.state === "complete") void context();
  };
  const read = (
    list: List,
    more = false,
    retry?: { before: string | undefined },
  ) => {
    if (
      stopped || list.pending ||
      more && !retry && !(list.replacement?.older ?? list.older)
    ) return;
    if (retry) list.terminalAuthFailure = false;
    if (!more && !retry) {
      list.replacement = list.covered && list.items.length
        ? { items: [], older: null, goal: list.items.length }
        : undefined;
    }
    const abort = new AbortController(), intent = rpc.intent();
    const pending = {
      intent,
      epoch: epoch(),
      abort,
      before: retry
        ? retry.before
        : more
        ? (list.replacement?.older ?? list.older)!
        : undefined,
      revision: -1,
    };
    list.revision++;
    list.pending = pending;
    list.started = Date.now();
    progress.receive(sessionListKey(list.input), {
      generation: intent.key,
      phase: "reading",
      eligible: null,
      completed: 0,
      queued: 0,
      chunks: 0,
      messages: 0,
      activeMs: 0,
      started: list.started,
      advanced: list.started,
      wait: "waiting for native data",
    });
    if (!isSessionListAuthUnavailable(list.readout)) {
      list.readout = { tag: "loading", value: list.readout.value };
    }
    changed();
    void rpc.call("sessions.list", { ...list.input, before: pending.before }, {
      intent,
      signal: abort.signal,
    }).then((page) => {
      if (list.pending === pending && !abort.signal.aborted) {
        apply(list, page);
      }
    }).catch((error: unknown) => {
      if (list.pending !== pending || abort.signal.aborted) return;
      failRead(list, pending, error);
    }).finally(() => {
      if (list.pending === pending) {
        list.pending = undefined;
        changed();
        if (list.replacement?.older && list.active) {
          read(list, true);
        } else if (list.dirty && list.active && !list.terminalAuthFailure) {
          list.dirty = false;
          read(list);
        } else advance(list);
      }
    });
  };
  const advance = (list: List) => {
    if (
      !list.active || list.loading || list.readout.tag === "failed" ||
      !list.older || list.pending
    ) return;
    const visible = new Set(list.visible ?? []);
    if (list.order?.().slice(-5).some((id) => visible.has(id))) {
      read(list, true);
    }
  };
  return {
    get(input: SessionListInput): List {
      void store.state.revision;
      const key = sessionListKey(input);
      let list = lists.get(key);
      if (!list) {
        const previous = [...lists.values()].find((value) =>
          value.input.directory === input.directory &&
          value.input.parentID === input.parentID && value.ready
        );
        const cachedRows = !previous && (input.query ?? "") === "" &&
            input.parentID == null && cache
          ? cachedProjectSessionRows(
            cache.cached(input.directory),
            input.directory,
          )
          : [];
        const initialItems = previous?.items ?? cachedRows;
        const initialStructures = previous?.structures ?? cachedRows;
        const initialValue = previous
          ? previous.readout.value
          : cachedRows.length > 0
          ? cachedRows
          : undefined;
        list = {
          input,
          items: initialItems,
          structures: initialStructures,
          older: null,
          readout: { tag: "loading", value: initialValue },
          get ready() {
            return this.readout.value !== undefined;
          },
          get loading() {
            return this.readout.tag === "loading";
          },
          active: true,
          revision: 0,
          seeded: !previous && cachedRows.length > 0 ? true : undefined,
          retained: new Map(),
          started: Date.now(),
        };
        lists.set(key, list);
        read(list);
      } else if (!list.active) {
        list.active = true;
        if (
          !list.terminalAuthFailure &&
          (list.loading || list.dirty ||
            isSessionListAuthUnavailable(list.readout))
        ) {
          list.dirty = false;
          read(list);
        }
      }
      return list;
    },
    more: (list: List) => read(list, true),
    /** Read-only snapshot of in-memory root session rows across directories without triggering reads. */
    peek(directories: readonly string[]): SessionStructure[] {
      const scopes = new Set(directories);
      const rows = new Map<string, SessionStructure>();
      for (const list of lists.values()) {
        if (
          !scopes.has(list.input.directory) ||
          (list.input.query ?? "") !== "" ||
          list.input.parentID != null
        ) continue;
        for (const row of list.structures) {
          if (!rows.has(row.id)) rows.set(row.id, row);
        }
      }
      return [...rows.values()];
    },
    confirmed: (list: List) =>
      !!list.covered && !list.dirty &&
      (list.readout.tag === "ready" || list.readout.tag === "empty"),
    refreshing: (list: List) => isSessionListBackgroundRefresh(list),
    progress: (list: List) =>
      progress.display(sessionListKey(list.input), "Loading sessions"),
    structures(
      list: List,
      context: readonly (SessionStructure & { retained?: boolean })[],
    ) {
      const previous = projections.get(list);
      if (
        previous?.source === list.structures && previous.context === context
      ) return previous.value;
      for (const item of context) {
        if (item.retained) {
          list.retained.set(item.id, {
            id: item.id,
            directory: item.directory,
            title: item.title,
            timeCreated: item.timeCreated,
            parentID: item.parentID,
            hierarchy: item.hierarchy,
          });
        } else list.retained.delete(item.id);
      }
      const values = new Map(list.structures.map((item) => [item.id, item]));
      for (const item of list.retained.values()) values.set(item.id, item);
      for (const item of context) values.set(item.id, item);
      const value = [...values.values()];
      projections.set(list, { source: list.structures, context, value });
      return value;
    },
    viewport(
      list: List,
      keys: readonly string[],
      order: () => readonly string[] = () => list.items.map((item) => item.id),
    ) {
      list.visible = keys;
      list.order = order;
      advance(list);
    },
    activate(input: SessionListInput | readonly SessionListInput[]) {
      const inputs = Array.isArray(input) ? input : [input as SessionListInput];
      for (const list of lists.values()) {
        if (
          inputs.some((scope) =>
            list.input.directory === scope.directory &&
            (list.input.query ?? "") === (scope.query ?? "")
          )
        ) continue;
        list.active = false;
        progress.reset(sessionListKey(list.input));
        list.pending?.abort.abort();
        list.pending = undefined;
      }
    },
    receive(frame: ServerFrame) {
      if (frame.t === "sessions.changed") {
        for (const list of lists.values()) {
          if (list.input.directory !== frame.directory) {
            continue;
          }
          if (list.terminalAuthFailure) continue;
          list.dirty = true;
          if (!list.active) continue;
          queueMicrotask(() => {
            if (
              list.active && list.dirty && !list.pending && !stopped &&
              !list.terminalAuthFailure
            ) {
              list.dirty = false;
              read(list);
            }
          });
        }
        return;
      }
      if (frame.t !== "load.chunk" || frame.data.kind !== "session-list") {
        return;
      }
      for (const list of lists.values()) {
        if (!list.active) continue;
        const pending = list.pending;
        if (
          !pending || frame.epoch !== pending.epoch ||
          !rpc.requests.matches(pending.intent, frame.request)
        ) continue;
        if (frame.load.revision <= pending.revision) continue;
        if (frame.data.offset === 0) pending.chunks = [];
        if (frame.data.offset !== (pending.chunks?.length ?? 0)) continue;
        pending.chunks ??= [];
        pending.chunks.push(...frame.data.items);
        apply(list, {
          items: pending.chunks,
          older: frame.data.older,
          load: frame.load,
        });
      }
    },
    refresh(clearAuth = true) {
      for (const list of lists.values()) {
        if (clearAuth) list.terminalAuthFailure = false;
        if (list.terminalAuthFailure) continue;
        list.dirty = true;
        if (!list.active) continue;
        list.dirty = false;
        list.pending?.abort.abort();
        list.pending = undefined;
        read(list);
      }
    },
    seedProject(cached: CachedProject) {
      let updated = false;
      for (const list of lists.values()) {
        if (
          list.covered || list.items.length > 0 ||
          (list.input.query ?? "") !== "" || list.input.parentID != null
        ) continue;
        const rows = cachedProjectSessionRows(cached, list.input.directory);
        if (!rows.length) continue;
        list.items = rows;
        list.structures = rows;
        list.seeded = true;
        list.readout = list.readout.tag === "failed"
          ? { ...list.readout, value: rows }
          : { tag: "loading", value: rows };
        updated = true;
      }
      if (updated) changed();
    },
    clearSeed() {
      let updated = false;
      for (const list of lists.values()) {
        if (!list.seeded && !list.items.length && !list.covered) continue;
        list.seeded = false;
        list.covered = false;
        list.replacement = undefined;
        list.items = [];
        list.structures = [];
        list.retained.clear();
        list.readout = { tag: "loading", value: undefined };
        updated = true;
      }
      if (updated) changed();
    },
    clearAuthBlock() {
      for (const list of lists.values()) {
        if (!list.terminalAuthFailure) continue;
        list.terminalAuthFailure = false;
        list.dirty = true;
        if (!list.active || list.pending) continue;
        list.dirty = false;
        read(list);
      }
    },
    stop() {
      stopped = true;
      progress.stop();
      for (const list of lists.values()) list.pending?.abort.abort();
      lists.clear();
    },
  };
}
