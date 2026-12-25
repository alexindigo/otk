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
import { entityKey, ROLLUP_PRIORITY, rollupStatus } from "@otk/protocol";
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
  /** Expose only specific keys as fresh while the rest of the replica stays stale. */
  markFresh?(keys: readonly string[]): void;
  /** Whether a specific key is fresh (either replica is fresh or key was refreshed). */
  isFresh?(key: string): boolean;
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

export function createEntityStateStore(o: {
  read: () => Readonly<Record<string, EntityState>> | undefined;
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
  const freshKeys = new Set<string>();
  let stale = false, stopped = false;
  const read = (k: string) => o.read()?.[k];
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
        ? new Set([...known.keys(), ...Object.keys(o.read() ?? {})])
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
      const hadFresh = value && freshKeys.size > 0;
      if (stale === value && !hadFresh) return;
      stale = value;
      const cleared = freshKeys.size ? [...freshKeys] : [];
      freshKeys.clear();
      store.update((s) => {
        s.stale = value;
        s.revision++;
        for (const key of cleared) s.keys[key] = (s.keys[key] ?? 0) + 1;
      });
      publish("all");
    },
    markFresh(keys) {
      if (stopped || !stale || o.connected?.() === false) return;
      const added: string[] = [];
      for (const key of keys) {
        if (freshKeys.has(key)) continue;
        freshKeys.add(key);
        added.push(key);
      }
      if (!added.length) return;
      store.update((s) => {
        s.revision++;
        for (const key of added) s.keys[key] = (s.keys[key] ?? 0) + 1;
      });
      publish(added);
    },
    isFresh(k) {
      void store.state.stale;
      void store.state.keys[k];
      return o.connected?.() !== false && (!stale || freshKeys.has(k));
    },
    get(k) {
      void store.state.keys[k];
      return read(k);
    },
    *values() {
      yield* Object.values(o.read() ?? {});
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
  return source && "state" in source ? source.state : entityState(source, key);
}

export function entityFresh(
  store:
    | (
      & Pick<EntityStateStore, "get">
      & Partial<Pick<EntityStateStore, "isStale" | "isFresh">>
    )
    | undefined,
  key: string | undefined,
): boolean {
  if (!store || !key) return false;
  if (!store.isStale) return true;
  return store.isFresh?.(key) ?? false;
}

export function freshEntity(
  store:
    | (
      & Pick<EntityStateStore, "get">
      & Partial<Pick<EntityStateStore, "isStale" | "isFresh">>
    )
    | undefined,
  key: string | undefined,
): EntityState | undefined {
  return entityFresh(store, key) ? store!.get(key!) : undefined;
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
  return entityWorking(freshEntity(source, key));
}

export function requestVisible(
  store: EntityStateStore,
  kind: "permission" | "question" | "form",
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
  const requests = kind === "permission"
    ? evidence?.requests?.permissions
    : kind === "question"
    ? evidence?.requests?.questions
    : evidence?.requests?.forms;
  return requests?.some((request) => request.id === id) ?? false;
}

export function permissionVisible(
  store: EntityStateStore,
  sessionID: string,
  id: string,
  presentation: "fresh" | "cached-draft" = "fresh",
): boolean {
  return requestVisible(store, "permission", sessionID, id, presentation);
}

/** D92 composes checkout lamps without treating collection rows as evidence. */
export function combinedLamp(
  store: EntityStateStore,
  keys: readonly string[],
): EntityLamp {
  const state = rollupStatus(...keys.map((key) => lamp(store, key)));
  const working = keys.some((key) => lampRunning(store, key));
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
  return freshEntity(store, k)?.state ?? "none";
}

export function taskHelpers(
  store: EntityStateStore,
  key?: string,
): TaskHelpers | undefined {
  return freshEntity(store, key)?.helpers;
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
  return freshEntity(store, key)?.shells;
}

export function sessionShellsState(
  store?: EntityStateStore,
  key?: string,
): CollectionState {
  const session = freshEntity(store, key);
  return collectionState(session !== undefined, session?.shells?.count ?? 0);
}

export function sessionTerminals(
  store: EntityStateStore | undefined,
  key: string | undefined,
): EntityState["terminals"] {
  return freshEntity(store, key)?.terminals;
}

export function entityUnseenCount(
  store: EntityStateStore | undefined,
  key: string | undefined,
): number {
  return freshEntity(store, key)?.counts.unseen ?? 0;
}

export function sessionUnseenCount(
  store: EntityStateStore | undefined,
  key: string | undefined,
): number {
  return entityUnseenCount(store, key);
}

/** Own-session evidence only. Descendant counts retain their explicit scope. */
export function sessionEvidence(
  store: EntityStateStore,
  k: string,
): SessionEvidence | undefined {
  return freshEntity(store, k)?.evidence;
}

export interface SessionActivityState {
  /** Own native run, retry backoff, continuation, or ledger work. Background
   * shells and helpers (work evidence alone) never count as the session's run. */
  running: boolean;
  /** Whether stop, delete, or undo should abort active work. */
  abortable: boolean;
  /** Whether revert or undo must interrupt active work before proceeding. */
  blocksRevert: boolean;
  /** Whether incoming prompts render as queued behind active work. */
  queuesPrompts: boolean;
}

/** Single activity selector covering native runs, retry backoff, continuation,
 * and optional ledger-running commands or shells (E1). Work evidence is left out:
 * background jobs never take over the composer or queue prompts. */
export function sessionActivity(
  store: EntityStateStore | undefined,
  key: string | undefined,
  ledgerRunning = false,
): SessionActivityState {
  const evidence = store && key ? sessionEvidence(store, key) : undefined;
  const active = ledgerRunning ||
    evidence?.nativeRun === true ||
    evidence?.continuation === true ||
    evidence?.retry !== undefined;
  return {
    running: active,
    abortable: active,
    blocksRevert: active,
    queuesPrompts: active,
  };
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
export function label(state: ProjectStatus, _cause?: BlockedCause): string {
  return ENTITY_LABELS[state];
}
/** Names are emphasized while the entity has unseen finishes. */
export function emphasis(store: EntityStateStore, k: string): boolean {
  return entityUnseenCount(store, k) > 0;
}
/** Published unseen runs of this session and its full subtree (D70). */
export function attentionCount(store: EntityStateStore, k: string): number {
  const value = freshEntity(store, k);
  return (value?.counts.unseen ?? 0) +
    (value?.evidence?.descendants.unseen ?? 0);
}
/** Sessions that need the user: blocked, or finished and not seen. */
export function attention(
  store: EntityStateStore,
  k: string,
): { blocked: number; finished: number } {
  const value = freshEntity(store, k)?.counts;
  return { blocked: value?.blocked ?? 0, finished: value?.finished ?? 0 };
}
/** Counts unique sessions across live sidecars, rather than delivery receipts. */
export function globalAttention(stores: Iterable<EntityStateStore>): number {
  let total = 0;
  for (const store of stores) {
    const counts = freshEntity(store, entityKey("global", "global"))?.counts;
    if (counts) total += counts.blocked + counts.finished;
  }
  return total;
}
export function liveWork(
  store: EntityStateStore,
  k: string,
): SessionEvidence["liveWork"] {
  return freshEntity(store, k)?.evidence?.liveWork;
}

/** Read the server's selected composer verdict, with the usual stale fence. */
export function sessionComposerLink(
  store: EntityStateStore | undefined,
  sessionID: string,
): ComposerLinkState {
  return freshEntity(store, entityKey("session", sessionID))?.composerLink ??
    "none";
}
