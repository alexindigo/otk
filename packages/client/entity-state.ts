// SPDX-License-Identifier: LGPL-3.0-only
import type {
  BlockedCause,
  ComposerLinkState,
  EntityLamp,
  EntityState,
  ProjectStatus,
  RunningShells,
  SessionEvidence,
  TaskHelpers,
} from "@otk/protocol";
import {
  entityKey,
  parseEntityKey,
  ROLLUP_PRIORITY,
  rollupStatus,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import { type CollectionState, collectionState } from "./collection-state.ts";
import { equalRecordContent } from "./reconcile-keyed.ts";

export interface EntityTransition {
  key: string;
  from: ProjectStatus;
  to: ProjectStatus;
  cause?: BlockedCause;
  origin: "live" | "historical" | "unknown";
}
export interface LampOptions {
  /** Kept for callers; WP5 applies one grace to every surface and motion. */
  surface?: "lamp" | "composer";
  reducedMotion?: boolean;
  now: number;
}
/** Presentation view of the inbox's entity replica (decision 62). The inbox
 * owns the revision-fenced states; this adds only transitions and staleness. */
export interface EntityStateStore {
  /** The inbox accepted these keys ("all" for a baseline). */
  observe(
    keys: readonly string[] | "all",
    origin: EntityTransition["origin"],
  ): void;
  /** Connection lost: every selector reads "none" until fresh state (D6). */
  stale(value: boolean): void;
  get(key: string): EntityState | undefined;
  /** Borrow the accepted baseline; no presentation or second replica. */
  values(): Iterable<EntityState>;
  readonly isStale: boolean;
  /** Reactive dependency: changes on every accepted change. */
  readonly revision: number;
  subscribe(listener: (transition: EntityTransition) => void): () => void;
  /** Evidence and stale changes, including changes with no lamp transition. */
  observeChanges(
    listener: (keys: readonly string[] | "all") => void,
    key?: string,
  ): () => void;
  stop(): void;
}

/** Combine server-changed entity keys and draft-overlay-changed keys into one
 * deduplicated key set for a single atomic `EntityStateStore.observe` pass. */
export function mergeObservedEntityKeys(
  primary: readonly string[] | "all",
  overlayChanged: readonly string[],
): readonly string[] | "all" {
  if (primary === "all") return "all";
  if (!overlayChanged.length) return primary;
  if (!primary.length) return [...overlayChanged];
  const merged = new Set(primary);
  for (const key of overlayChanged) merged.add(key);
  return [...merged];
}

/** Merge client-owned unsent draft counts into a published entity state using
 * the canonical rollup order without mutating server terminal counts. */
export function applyUnsentDraftOverlay(
  base: EntityState | undefined,
  kind: EntityState["kind"],
  id: string,
  unsentDrafts: number,
): EntityState | undefined {
  if (unsentDrafts <= 0) return base;
  const state = rollupStatus(base?.state, "dependencies");
  if (!base) {
    return {
      ...presentedEntity(kind, id, state),
      previous: "none",
      unsentDrafts,
    };
  }
  return {
    ...base,
    state,
    unsentDrafts,
  };
}

export function createEntityStateStore(o: {
  read: () => Readonly<Record<string, EntityState>> | undefined;
  overlay?: () => ReadonlyMap<string, number> | undefined;
  factory?: StateFactory;
  /** The connection's reactive state; a lost link makes every state stale. */
  connected?: () => boolean;
}): EntityStateStore {
  const store = (o.factory ?? createState)({
    revision: 0,
    stale: false,
    keys: {} as Record<string, number>,
  });
  const known = new Map<string, EntityState>();
  const listeners = new Set<(transition: EntityTransition) => void>();
  const observers = new Set<(keys: readonly string[] | "all") => void>();
  const keyed = new Map<
    string,
    Set<(keys: readonly string[] | "all") => void>
  >();
  let stale = false, stopped = false;
  const read = (k: string): EntityState | undefined => {
    const base = o.read()?.[k];
    const unsent = o.overlay?.()?.get(k) ?? 0;
    if (unsent <= 0) return base;
    const parsed = parseEntityKey(k);
    if (!parsed) return base;
    return applyUnsentDraftOverlay(base, parsed[0], parsed[1], unsent);
  };
  const publish = (keys: readonly string[] | "all") => {
    for (const observer of observers) observer(keys);
    const groups = keys === "all"
      ? keyed.values()
      : keys.map((key) => keyed.get(key));
    for (const group of groups) {
      for (const observer of group ?? []) observer(keys);
    }
  };
  return {
    observe(keys, origin) {
      if (stopped) return;
      const transitions: EntityTransition[] = [];
      const changed: string[] = [];
      const names = keys === "all"
        ? new Set([
          ...known.keys(),
          ...Object.keys(o.read() ?? {}),
          ...(o.overlay?.()?.keys() ?? []),
        ])
        : keys;
      for (const k of names) {
        const value = read(k),
          previous = known.get(k),
          before = previous?.state;
        if (equalRecordContent(previous, value)) continue;
        changed.push(k);
        if (!value) {
          known.delete(k);
          if (before && before !== "none") {
            transitions.push({
              key: k,
              from: before,
              to: "none",
              origin,
            });
          }
          continue;
        }
        // Standalone authorities can update their records in place before
        // notifying the binding. Retain the last compared content, not its
        // mutable source reference.
        known.set(k, structuredClone(value));
        if (before === value.state) continue;
        if ((before ?? "none") === value.state) continue;
        transitions.push({
          key: k,
          from: before ?? "none",
          to: value.state,
          ...(value.cause ? { cause: value.cause } : {}),
          origin,
        });
      }
      if (!changed.length) return;
      store.update((s) => {
        s.revision++;
        for (const key of changed) s.keys[key] = (s.keys[key] ?? 0) + 1;
      });
      publish(changed);
      for (const transition of transitions) {
        for (const listener of listeners) listener(transition);
      }
    },
    stale(value) {
      if (stale === value) return;
      stale = value;
      store.update((s) => {
        s.stale = value;
        s.revision++;
      });
      publish("all");
    },
    get(k) {
      void store.state.keys[k];
      return read(k);
    },
    *values() {
      const base = o.read() ?? {};
      const overlay = o.overlay?.();
      const seen = new Set<string>();
      for (const k of Object.keys(base)) {
        seen.add(k);
        const value = read(k);
        if (value) yield value;
      }
      if (overlay) {
        for (const k of overlay.keys()) {
          if (seen.has(k)) continue;
          const value = read(k);
          if (value) yield value;
        }
      }
    },
    get isStale() {
      // Imperative observers can run inside an outer reactive transaction.
      // Track the binding for views, but read the accepted freshness there too.
      void store.state.stale;
      return stale || o.connected?.() === false;
    },
    get revision() {
      return store.state.revision;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    observeChanges(listener, key) {
      const group = key
        ? keyed.get(key) ?? new Set<typeof listener>()
        : observers;
      if (key) keyed.set(key, group);
      group.add(listener);
      return () => {
        group.delete(listener);
        if (key && !group.size) keyed.delete(key);
      };
    },
    stop() {
      stopped = true;
      listeners.clear();
      observers.clear();
      keyed.clear();
    },
  };
}

/** A state held by a standalone consumer without a connection (an embedded
 * component or fixture), presented through the same selectors. */
export function presentedEntity(
  kind: EntityState["kind"],
  id: string,
  state: ProjectStatus,
  unseen = false,
): EntityState {
  return {
    kind,
    id,
    state,
    previous: state,
    counts: {
      blocked: state === "blocked" ? 1 : 0,
      working: state === "working" ? 1 : 0,
      finished: state === "finished" ? 1 : 0,
      unseen: unseen ? 1 : 0,
    },
  };
}

/** Authoritative running-work signal from one published EntityState. */
export function entityWorking(entry: EntityState | undefined): boolean {
  if (!entry) return false;
  return entry.counts.working > 0 ||
    entry.liveWork === true ||
    (entry.evidence?.descendants.working ?? 0) > 0;
}

/** Project a published state + running-work signal into its displayed lamp
 * state: active work under a neutral ("none") entity is green ("working"),
 * never a grey marble with a spinning ring. Higher-priority states (blocked,
 * finished, dependencies) keep their state and spin underneath. */
export function effectiveLampState(
  state: ProjectStatus,
  running: boolean,
): ProjectStatus {
  return state === "none" && running ? "working" : state;
}

/** Build a projected EntityLamp from one authoritative EntityState. */
export function entityLamp(entry: EntityState | undefined): EntityLamp {
  const working = entityWorking(entry);
  const state = effectiveLampState(entry?.state ?? "none", working);
  return working ? { state, working: true } : { state };
}

/** Read a published lamp from the replica or from one of its scoped rosters. */
export function lamp(publication: EntityLamp | undefined): ProjectStatus;
export function lamp(
  store: EntityStateStore | undefined,
  key: string | undefined,
): ProjectStatus;
export function lamp(
  source: EntityStateStore | EntityLamp | undefined,
  key?: string,
): ProjectStatus {
  if (!source) return "none";
  if ("state" in source) {
    return effectiveLampState(source.state, source.working === true);
  }
  if (!key || source.isStale) return "none";
  const entry = source.get(key);
  return effectiveLampState(entry?.state ?? "none", entityWorking(entry));
}

/** Read whether work is still running underneath a published lamp or entity. */
export function lampRunning(publication: EntityLamp | undefined): boolean;
export function lampRunning(
  store: EntityStateStore | undefined,
  key: string | undefined,
): boolean;
export function lampRunning(
  source: EntityStateStore | EntityLamp | undefined,
  key?: string,
): boolean {
  if (!source) return false;
  if ("state" in source) return source.working === true;
  return !source.isStale && !!key && entityWorking(source.get(key));
}

export function permissionVisible(
  store: EntityStateStore,
  sessionID: string,
  id: string,
  presentation: "fresh" | "cached-draft" = "fresh",
): boolean {
  // An already-admitted request may keep its unsent draft visible offline.
  // Never use the cached verdict for notification or action admission.
  const key = entityKey("session", sessionID);
  const evidence = presentation === "cached-draft"
    ? store.get(key)?.evidence
    : sessionEvidence(store, key);
  return evidence?.requests
    ?.permissions.some((request) => request.id === id) ?? false;
}

/** D92 composes checkout lamps without treating collection rows as evidence. */
export function combinedLamp(
  store: EntityStateStore,
  keys: readonly string[],
): EntityLamp {
  const working = keys.some((key) => lampRunning(store, key));
  const state = effectiveLampState(
    rollupStatus(...keys.map((key) => lamp(store, key))),
    working,
  );
  return working ? { state, working: true } : { state };
}

/** D92 ranks visible families by their published state, then activity time. */
export function compareDiscovery(
  a: { status: ProjectStatus; time: number },
  b: { status: ProjectStatus; time: number },
): number {
  return ROLLUP_PRIORITY.indexOf(a.status) -
      ROLLUP_PRIORITY.indexOf(b.status) || b.time - a.time;
}

export function entityState(
  store: EntityStateStore | undefined,
  k: string | undefined,
): ProjectStatus {
  return !store || !k || store.isStale ? "none" : store.get(k)?.state ?? "none";
}

export function taskHelpers(
  store: EntityStateStore,
  key?: string,
): TaskHelpers | undefined {
  return store.isStale || !key ? undefined : store.get(key)?.helpers;
}

export function taskHelpersState(
  store?: EntityStateStore,
  key?: string,
): CollectionState {
  const helpers = store && taskHelpers(store, key);
  return collectionState(helpers !== undefined, helpers?.ids.length ?? 0);
}

export function sessionShells(
  store: EntityStateStore,
  key: string,
): RunningShells | undefined {
  return store.isStale ? undefined : store.get(key)?.shells;
}

export function sessionShellsState(
  store?: EntityStateStore,
  key?: string,
): CollectionState {
  const session = !store || !key || store.isStale ? undefined : store.get(key);
  return collectionState(session !== undefined, session?.shells?.count ?? 0);
}

/** Own-session evidence only. Descendant counts retain their explicit scope. */
export function sessionEvidence(
  store: EntityStateStore,
  k: string,
): SessionEvidence | undefined {
  return store.isStale ? undefined : store.get(k)?.evidence;
}

/** Compatibility observation for session-row consumers. This is work evidence,
 * not the supervision lamp: a blocked session can still have fresh work. */
export function sessionWorkStatus(
  store: EntityStateStore,
  k: string,
): "idle" | "busy" | "retry" | undefined {
  const evidence = sessionEvidence(store, k);
  if (!evidence) return undefined;
  return evidence.retry ? "retry" : evidence.work ? "busy" : "idle";
}

/** Run evidence excludes background shell work, not V1's native execution. */
export function sessionRunning(store: EntityStateStore, key: string): boolean {
  return sessionEvidence(store, key)?.nativeRun === true;
}

export const ENTITY_LABELS: Readonly<Record<ProjectStatus, string>> = {
  blocked: "Needs you",
  working: "Working",
  finished: "Finished, not seen",
  dependencies: "Running in terminal",
  none: "No known activity",
};

/** Describe an amber ("dependencies") state honestly from terminal and draft counts. */
export function dependencyLabel(
  dependencies = 0,
  unsentDrafts = 0,
  includeCount = true,
): string {
  const parts: string[] = [];
  if (dependencies > 0) {
    parts.push(
      includeCount
        ? `${ENTITY_LABELS.dependencies} (${dependencies})`
        : ENTITY_LABELS.dependencies,
    );
  }
  if (unsentDrafts > 0) {
    parts.push(
      includeCount && unsentDrafts > 1
        ? `Unsent drafts (${unsentDrafts})`
        : "Unsent draft",
    );
  }
  return parts.length
    ? parts.join(", ")
    : includeCount
    ? `${ENTITY_LABELS.dependencies} (0)`
    : ENTITY_LABELS.dependencies;
}

/** Describe an entity's published lamp state honestly using its counts. */
export function entityLabel(
  store: EntityStateStore | undefined,
  key: string | undefined,
  includeCount = false,
): string {
  const state = lamp(store, key);
  if (state !== "dependencies") return ENTITY_LABELS[state];
  const entry = store && !store.isStale && key ? store.get(key) : undefined;
  return dependencyLabel(
    entry?.dependencies ?? 0,
    entry?.unsentDrafts ?? 0,
    includeCount,
  );
}

export function label(state: ProjectStatus, _cause?: BlockedCause): string {
  return ENTITY_LABELS[state];
}
/** Names are emphasized while the entity has unseen finishes. */
export function emphasis(store: EntityStateStore, k: string): boolean {
  const value = store.get(k);
  return !store.isStale && (value?.counts.unseen ?? 0) > 0;
}
/** Published unseen runs of this session and its full subtree (D70). */
export function attentionCount(store: EntityStateStore, k: string): number {
  const value = store.isStale ? undefined : store.get(k);
  return (value?.counts.unseen ?? 0) +
    (value?.evidence?.descendants.unseen ?? 0);
}
/** Sessions that need the user: blocked, or finished and not seen. */
export function attention(
  store: EntityStateStore,
  k: string,
): { blocked: number; finished: number } {
  const value = store.isStale ? undefined : store.get(k)?.counts;
  return { blocked: value?.blocked ?? 0, finished: value?.finished ?? 0 };
}
/** Counts unique sessions across live sidecars, rather than delivery receipts. */
export function globalAttention(stores: Iterable<EntityStateStore>): number {
  let total = 0;
  for (const store of stores) {
    if (store.isStale) continue;
    const counts = store.get(entityKey("global", "global"))?.counts;
    if (counts) total += counts.blocked + counts.finished;
  }
  return total;
}
export function liveWork(
  store: EntityStateStore,
  k: string,
): SessionEvidence["liveWork"] {
  if (store.isStale) return undefined;
  return store.get(k)?.evidence?.liveWork;
}

/** Read the server's selected composer verdict, with the usual stale fence. */
export function sessionComposerLink(
  store: EntityStateStore | undefined,
  sessionID: string,
): ComposerLinkState {
  return !store || store.isStale
    ? "none"
    : store.get(entityKey("session", sessionID))?.composerLink ?? "none";
}

/** Read the server's selected session task entity key, with the usual stale fence. */
export function sessionTaskKey(
  store: EntityStateStore | undefined,
  sessionID: string,
): string | undefined {
  return !store || store.isStale
    ? undefined
    : store.get(entityKey("session", sessionID))?.taskKey;
}

/** Prefer the server-published task entity key for the selected session,
 * falling back to the client trail's task key when absent. */
export function resolveSubagentsTaskKey(
  store: EntityStateStore | undefined,
  sessionID: string,
  trailTask?: string,
): string | undefined {
  return sessionTaskKey(store, sessionID) ?? trailTask;
}
