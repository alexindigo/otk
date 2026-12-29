// SPDX-License-Identifier: LGPL-3.0-only
import {
  entityKey,
  entityRetainsTranscript,
  type IndexEntry,
  isAttentionOp,
  type MessagePolicy,
  messagePolicy,
  type ServerFrame,
  shouldApplyFormsPendingRevision,
} from "@otk/protocol";
import type { SidecarConnection } from "./connection.ts";
import { entityWorking, sessionRunning } from "./entity-state.ts";
import { sessionKey } from "./index.ts";
import type { IndexChanges } from "./index.ts";
import {
  createTranscript,
  isNewerReadInProgress,
  type TranscriptOwner,
} from "./transcript.ts";
import { createSessionVerdicts } from "./session-verdicts.ts";
import { createState, type StateFactory } from "./state.ts";
import type { LocalCache } from "./local-cache.ts";
import {
  browserEnvironment,
  type ClientEnvironment,
  type EnvironmentTimer,
} from "./environment.ts";
import {
  MAX_WARM_FINISHED,
  selectAttentionWarm,
  selectSupervisionRetained,
} from "./transcript-warming.ts";

export {
  MAX_WARM_FINISHED,
  selectAttentionWarm,
  selectSupervisionRetained,
} from "./transcript-warming.ts";

type SupervisionEntity = NonNullable<
  Parameters<typeof entityRetainsTranscript>[0]
>;

export type {
  TranscriptGapState,
  TranscriptPresence,
  TranscriptState,
} from "./transcript.ts";

export interface BodyTarget {
  sidecarId: string;
  sessionID: string;
}
export interface ScopeRef {
  sidecarId: string;
  directory: string;
  taskID?: string;
}
export type Temperature = "screen" | "warm" | "cold";
export function openedReleased(input: {
  selected: boolean;
  deleted: boolean;
  refused: boolean;
  projectReleased: boolean;
}): boolean {
  return !input.selected &&
    (input.deleted || input.refused || input.projectReleased);
}
export interface TranscriptDemand {
  scope?: ScopeRef;
  sessions: readonly BodyTarget[];
  selected?: BodyTarget;
  /** An explicit cache-only preview without live RPC. */
  previewSelected?: BodyTarget;
  /** The session a route is opening. Its messages load at foreground priority
   * while navigation still works out where the session belongs. */
  incoming?: BodyTarget;
}
export interface TranscriptRange {
  first: string;
  last: string;
}
export interface TranscriptClock {
  now(): number;
  set(run: () => void, ms: number): unknown;
  clear(timer: unknown): void;
}
export interface TranscriptsOwner {
  created(
    sidecarId: string,
    receipt: import("@otk/protocol").ContentSession,
  ): void;
  createdInfo?(
    target: BodyTarget,
  ): import("@otk/protocol").ContentSession | undefined;
  setDemand(value: TranscriptDemand): void;
  interact(scope: ScopeRef): void;
  preload(
    target: BodyTarget,
    scope: ScopeRef,
    sessions: readonly BodyTarget[],
  ): void;
  get(target: BodyTarget): TranscriptOwner | undefined;
  /** Allocate the cold projection for restored local input, without acquiring native body demand. */
  restoreTarget(target: BodyTarget): TranscriptOwner;
  snapshotPage(
    target: BodyTarget,
    before?: string,
    signal?: AbortSignal,
    scope?: import("@otk/protocol").MessageSnapshotScope,
  ): Promise<import("@otk/protocol").MessagePage>;
  receive(sidecar: string, frame: ServerFrame, accepted: boolean): void;
  clearCachedPreviews?(sidecar: string): void;
  /** Save every changed transcript before the page goes away. */
  flushCache(): void;
  attachServer(sidecar: string): void;
  projectsChanged(sidecar: string): void;
  removeServer(sidecar: string): void;
  stop(): void;
}

/** Default quiet debounce before prefetching a behind background transcript. */
export const DEFAULT_IDLE_PREFETCH_MS = 1500;

/** Pure admission check for low-priority idle prefetch of behind background sessions. */
export function canStartIdlePrefetch(input: {
  foregroundBusy: boolean;
  hasPolicy: boolean;
  hasBehindCandidate: boolean;
}): boolean {
  return !input.foregroundBusy && input.hasPolicy && input.hasBehindCandidate;
}

/** Admission policy for queued transcript body reads. The selected session
 * never waits for a slot, and nothing else starts while it synchronizes.
 * Attention sessions warm one at a time and leave it a slot in reserve. */
export function canAdmitTranscriptJob(input: {
  limit: number | undefined;
  active: number;
  activeAttention: number;
  isSelected: boolean;
  isAttentionOnly: boolean;
  reserveForSelected: boolean;
  /** The selected session is still synchronizing. */
  foregroundBusy: boolean;
}): boolean {
  // Its own lane: no slot, policy or other read stands in front of it.
  if (input.isSelected) return true;
  if (
    input.limit === undefined || input.foregroundBusy ||
    input.active >= input.limit
  ) return false;
  if (input.isAttentionOnly) {
    if (input.activeAttention >= 1) return false;
    if (
      input.limit >= 2 && input.reserveForSelected &&
      input.active >= input.limit - 1
    ) {
      return false;
    }
  }
  return true;
}
const key = (target: BodyTarget) =>
  sessionKey(target.sidecarId, target.sessionID);
const scopeKey = (scope: ScopeRef) =>
  JSON.stringify([scope.sidecarId, scope.directory, scope.taskID]);
/** The collection's deadlines run on the client environment's clock. */
export function transcriptClock(
  environment: ClientEnvironment,
): TranscriptClock {
  return {
    now: () => environment.now(),
    set: (run, ms) => environment.setTimeout(run, ms),
    clear: (timer) => environment.clearTimeout(timer as EnvironmentTimer),
  };
}
interface Scope {
  ref: ScopeRef;
  targets: readonly BodyTarget[];
  interaction?: number;
  preload?: number;
  trigger?: string;
}
interface Job {
  id: string;
  target: BodyTarget;
  run(): Promise<unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  signal: AbortSignal;
  abort(): void;
  order: number;
}

/** One body per identity; scope demand, queue admission and cooling are independent of views. */
export function createTranscripts(o: {
  disclosures?: import("./disclosure.ts").Disclosures;
  retireScope?(scope: string): void;
  reportOperation?: import("./failure-features.ts").OperationReportPort;
  connection(id: string): SidecarConnection;
  entry(sidecar: string, session: string): IndexEntry | undefined;
  factory?: StateFactory;
  clock?: TranscriptClock;
  /** Timers and clock for every body; the browser page by default. */
  environment?: ClientEnvironment;
  changes?(server: string): IndexChanges | undefined;
  entities?(server: string): import("./entity-state.ts").EntityStateStore;
  localCache?(server: string): LocalCache | undefined;
  onSessionOwner?(target: BodyTarget, owner: string): void;
  projectReleased?(target: BodyTarget): boolean;
  retainEntry?(target: BodyTarget): () => void;
  /** Quiet debounce before background prefetch starts; injectable for deterministic tests. */
  idlePrefetchMs?: number;
}): TranscriptsOwner {
  const environment = o.environment ?? browserEnvironment();
  const clock = o.clock ?? transcriptClock(environment);
  const idlePrefetchMs = o.idlePrefetchMs ?? DEFAULT_IDLE_PREFETCH_MS;
  const resources = new Map<
    string,
    { target: BodyTarget; owner: TranscriptOwner }
  >();
  const createdReceipts = new Map<
    string,
    import("@otk/protocol").ContentSession
  >();
  const scopes = new Map<string, Scope>(),
    policies = new Map<string, MessagePolicy>();
  const opened = new Map<
    string,
    { target: BodyTarget; release?: () => void }
  >();
  const retainOpened = (target: BodyTarget) => {
    const id = key(target);
    if (!opened.has(id)) {
      opened.set(id, { target, release: o.retainEntry?.(target) });
    }
  };
  const dropOpened = (id: string) => {
    const record = opened.get(id);
    if (!record) return;
    opened.delete(id);
    record.release?.();
  };
  const attentionSessions = new Map<string, string[]>(),
    attentionSet = new Map<string, Set<string>>(),
    principals = new Map<string, string>(),
    formsRevisions = new Map<string, number>();
  const queue: Job[] = [],
    active = new Map<string, number>(),
    activeAttention = new Map<string, number>(),
    activeSelected = new Map<string, number>(),
    activeByTarget = new Map<string, number>();
  const queued = new Map<string, number>(),
    priorities = new Map<string, number>(),
    prefetchTimers = new Map<string, unknown>();
  let demand: TranscriptDemand = { sessions: [] },
    selectedID: string | undefined,
    incomingID: string | undefined,
    // The session the user is waiting for: the one opening, else the one shown.
    foreground: BodyTarget | undefined,
    foregroundID: string | undefined,
    timer: unknown,
    stopped = false,
    serial = 0;
  const supervision = new Map<string, {
    retained: Set<string>;
    eligible: Map<string, SupervisionEntity>;
    liveFinishes: Set<string>;
    release(): void;
  }>();
  let scopeWarm = new Map<string, BodyTarget>(), applying = false;
  // The sidecar's Session Directory refusals: a refused session leaves warm
  // supervision at once (it stays visible) and is never read again here.
  const verdicts = createSessionVerdicts(o.entry, (target) => {
    const state = supervision.get(target.sidecarId);
    state?.eligible.delete(target.sessionID);
    state?.retained.delete(target.sessionID);
    if (!applying) queueMicrotask(() => !stopped && applyTemperature(target));
  });
  const policy = (server: string) =>
    policies.get(server) ?? o.connection(server).messages;
  const rank = (id: string) => priorities.get(id) ?? Infinity;
  const dequeue = (server: string) => {
    const count = queued.get(server)! - 1;
    if (count) queued.set(server, count);
    else queued.delete(server);
  };
  /** The foreground session has a read queued or running, or awaits the
   * server's answer to its saved position. */
  const foregroundLaneBusy = (server: string): boolean => {
    const target = foreground, id = foregroundID;
    if (target?.sidecarId !== server || id === undefined) return false;
    return activeByTarget.has(id) || queue.some((job) => job.id === id) ||
      (o.connection(server).resumingTranscript?.(target.sessionID) ?? false);
  };
  const foregrounds = new Set<string>();
  const publishForeground = () => {
    const servers = new Set(foregrounds);
    if (foreground) servers.add(foreground.sidecarId);
    for (const server of servers) {
      const busy = foregroundLaneBusy(server);
      if (busy) foregrounds.add(server);
      else foregrounds.delete(server);
      o.connection(server).foreground?.(busy);
    }
  };
  /** Idle prefetch of behind background sessions waits until the server's
   * read queue is quiet and the selected session is neither loading nor working. */
  const idlePrefetchBusy = (server: string): boolean => {
    if (
      foregroundLaneBusy(server) || (active.get(server) ?? 0) > 0 ||
      (queued.get(server) ?? 0) > 0
    ) {
      return true;
    }
    if (demand.selected?.sidecarId === server) {
      const selectedOwner = resources.get(key(demand.selected))?.owner;
      if (
        selectedOwner &&
        (selectedOwner.state.loading || selectedOwner.state.paging ||
          isNewerReadInProgress(selectedOwner.state.newerMessages))
      ) return true;
      const serverEntities = o.entities?.(server);
      if (serverEntities) {
        const selectedKey = entityKey("session", demand.selected.sessionID);
        if (
          entityWorking(serverEntities.get(selectedKey)) ||
          sessionRunning(serverEntities, selectedKey)
        ) return true;
      }
    }
    return false;
  };
  const findBehindPrefetchTarget = (
    server: string,
  ): { target: BodyTarget; owner: TranscriptOwner } | undefined => {
    let best: { target: BodyTarget; owner: TranscriptOwner } | undefined;
    let bestRank = Infinity;
    for (const [id, value] of resources) {
      if (value.target.sidecarId !== server) continue;
      const st = value.owner.state;
      if (
        st.temperature !== "warm" || !st.behind ||
        isNewerReadInProgress(st.newerMessages) ||
        st.loading || st.pageError !== undefined ||
        verdicts.refused(value.target) !== undefined ||
        o.entry(server, value.target.sessionID)?.deleted
      ) continue;
      const r = rank(id);
      if (!best || r < bestRank) {
        best = value;
        bestRank = r;
      }
    }
    return best;
  };
  const cancelIdlePrefetch = (server: string) => {
    const existing = prefetchTimers.get(server);
    if (existing !== undefined) {
      clock.clear(existing);
      prefetchTimers.delete(server);
    }
  };
  const scheduleIdlePrefetch = (server: string, reset = false) => {
    if (stopped) return;
    const candidate = findBehindPrefetchTarget(server);
    if (!candidate) {
      cancelIdlePrefetch(server);
      return;
    }
    if (
      !canStartIdlePrefetch({
        foregroundBusy: idlePrefetchBusy(server),
        hasPolicy: policy(server) !== undefined,
        hasBehindCandidate: true,
      })
    ) {
      cancelIdlePrefetch(server);
      return;
    }
    if (reset) cancelIdlePrefetch(server);
    if (prefetchTimers.has(server)) return;
    const handle = clock.set(() => {
      if (prefetchTimers.get(server) === handle) prefetchTimers.delete(server);
      if (stopped || idlePrefetchBusy(server)) return;
      const next = findBehindPrefetchTarget(server);
      if (!next) return;
      void next.owner.prefetchHead?.().finally(() => {
        if (!stopped) scheduleIdlePrefetch(server);
      });
    }, idlePrefetchMs);
    prefetchTimers.set(server, handle);
  };
  const pump = () => {
    if (stopped || applying) return;
    admit();
    publishForeground();
  };
  const admit = () => {
    const selectedQueued = queue.some((job) => job.id === foregroundID);
    const busy = new Map(
      [...queued.keys()].map((server) => [server, foregroundLaneBusy(server)]),
    );
    // Avoid sorting a blocked warm queue unless the selected lane can run.
    if (
      ![...queued.keys()].some((server) => {
        if (selectedQueued && foreground?.sidecarId === server) {
          return true;
        }
        const limit = policy(server)?.concurrency;
        return limit !== undefined && !busy.get(server) &&
          (active.get(server) ?? 0) < limit;
      })
    ) return;
    queue.sort((a, b) => rank(a.id) - rank(b.id) || a.order - b.order);
    for (let i = 0; i < queue.length;) {
      const job = queue[i],
        server = job.target.sidecarId,
        limit = policy(server)?.concurrency,
        activeCount = active.get(server) ?? 0;
      const isSelected = foregroundID !== undefined &&
        job.id === foregroundID;
      const serverAttention = !isSelected
        ? attentionSet.get(server)
        : undefined;
      const isAttentionOnly = !!serverAttention &&
        !scopeWarm.has(job.id) &&
        serverAttention.has(job.target.sessionID) &&
        !(supervision.get(server)?.retained.has(job.target.sessionID) ?? false);
      const reserveForSelected = foreground?.sidecarId === server &&
        (activeSelected.get(server) ?? 0) === 0;
      if (
        !canAdmitTranscriptJob({
          foregroundBusy: busy.get(server) ?? false,
          limit,
          active: activeCount,
          activeAttention: activeAttention.get(server) ?? 0,
          isSelected,
          isAttentionOnly,
          reserveForSelected,
        })
      ) {
        i++;
        continue;
      }
      queue.splice(i, 1);
      dequeue(server);
      job.signal.removeEventListener("abort", job.abort);
      if (job.signal.aborted) {
        job.reject(job.signal.reason);
        continue;
      }
      active.set(server, (active.get(server) ?? 0) + 1);
      activeByTarget.set(job.id, (activeByTarget.get(job.id) ?? 0) + 1);
      if (isSelected) {
        activeSelected.set(server, (activeSelected.get(server) ?? 0) + 1);
      }
      if (isAttentionOnly) {
        activeAttention.set(server, (activeAttention.get(server) ?? 0) + 1);
      }
      void job.run().then(job.resolve, job.reject).finally(() => {
        active.set(server, (active.get(server) ?? 1) - 1);
        const left = activeByTarget.get(job.id)! - 1;
        if (left) activeByTarget.set(job.id, left);
        else activeByTarget.delete(job.id);
        if (isSelected) {
          activeSelected.set(server, (activeSelected.get(server) ?? 1) - 1);
        }
        if (isAttentionOnly) {
          activeAttention.set(server, (activeAttention.get(server) ?? 1) - 1);
        }
        pump();
        scheduleIdlePrefetch(server);
      });
    }
  };
  const acquire = <T>(
    target: BodyTarget,
    run: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (stopped || signal.aborted) {
        reject(signal.reason ?? new Error("Transcripts stopped"));
        return;
      }
      const job: Job = {
        id: key(target),
        target,
        run,
        signal,
        order: ++serial,
        resolve: (value) => resolve(value as T),
        reject,
        abort: () => {
          const at = queue.indexOf(job);
          if (at >= 0) {
            queue.splice(at, 1);
            dequeue(target.sidecarId);
            // A cancelled foreground read no longer holds the others back.
            queueMicrotask(pump);
          }
          signal.removeEventListener("abort", job.abort);
          reject(signal.reason);
        },
      };
      signal.addEventListener("abort", job.abort, { once: true });
      queue.push(job);
      queued.set(target.sidecarId, (queued.get(target.sidecarId) ?? 0) + 1);
      cancelIdlePrefetch(target.sidecarId);
      pump();
    });
  /** Reading ahead of navigation is a guess. If the session turns out not to
   * exist, navigation says so; the early read stays silent. */
  const reporter = (target: BodyTarget): typeof o.reportOperation =>
    o.reportOperation && ((report) => {
      const id = key(target);
      if (id === incomingID && id !== selectedID) return;
      return o.reportOperation!(report);
    });
  const resource = (target: BodyTarget) => {
    let value = resources.get(key(target));
    if (!value) {
      value = {
        target,
        owner: createTranscript(
          target,
          o.connection,
          o.entry,
          (run, signal) => acquire(target, run, signal),
          o.factory ?? createState,
          () => policy(target.sidecarId),
          o.entities?.(target.sidecarId),
          o.disclosures,
          o.retireScope,
          reporter(target),
          verdicts,
          o.localCache?.(target.sidecarId),
          o.onSessionOwner,
          environment,
          () => {
            pump();
            scheduleIdlePrefetch(target.sidecarId);
          },
        ),
      };
      resources.set(key(target), value);
    }
    return value.owner;
  };
  const clearCachedPreviews = (server: string) => {
    for (const value of resources.values()) {
      if (value.target.sidecarId === server) {
        value.owner.clearCachedPreview?.();
      }
    }
  };
  const isSelected = (target: BodyTarget) =>
    !!demand.selected && key(target) === key(demand.selected) ||
    !!demand.previewSelected && key(target) === key(demand.previewSelected);
  const releaseOpened = (target: BodyTarget, input: {
    id: string;
    selected: boolean;
    deleted: boolean;
    refused: boolean;
  }) => {
    if (
      !openedReleased({
        ...input,
        projectReleased: !input.selected &&
          (o.projectReleased?.(target) ?? false),
      })
    ) return false;
    const { id } = input;
    dropOpened(id);
    for (const [scopeID, scope] of scopes) {
      if (!demand.scope || scopeID !== scopeKey(demand.scope)) {
        scope.targets = scope.targets.filter((t) => key(t) !== id);
      }
    }
    scopeWarm.delete(id);
    return true;
  };
  const releasePrincipal = (server: string) => {
    const activeTargets: BodyTarget[] = [];
    for (const [id, { target }] of opened) {
      if (target.sidecarId !== server) continue;
      if (isSelected(target)) activeTargets.push(target);
      dropOpened(id);
    }
    for (const [id, scope] of scopes) {
      if (scope.ref.sidecarId === server) scopes.delete(id);
    }
    attentionSessions.delete(server);
    attentionSet.delete(server);
    const state = supervision.get(server);
    state?.retained.clear();
    state?.eligible.clear();
    state?.liveFinishes.clear();
    for (const [id, value] of resources) {
      if (value.target.sidecarId !== server) continue;
      scopeWarm.delete(id);
      value.owner.temperature("cold", false);
    }
    clearCachedPreviews(server);
    for (const target of activeTargets) retainOpened(target);
  };
  const applyTemperature = (target: BodyTarget) => {
    const server = target.sidecarId, sessionID = target.sessionID;
    const id = sessionKey(server, sessionID);
    const selected = id === selectedID;
    const previewSelected = !selected && !!demand.previewSelected &&
      id === key(demand.previewSelected);
    const deleted = !!o.entry(server, sessionID)?.deleted;
    const refused = verdicts.refused(target) !== undefined;
    // Standalone transcript consumers without an entity source keep the legacy
    // scope contract. The application installs the same entity port for every
    // sidecar and adds selection to those canonical verdicts.
    const retained = !!o.entities && (selected ||
      supervision.get(server)?.retained.has(sessionID));
    if (retained) {
      priorities.set(id, Math.min(rank(id), Number.MAX_SAFE_INTEGER));
    }
    const attention = attentionSet.get(server)?.has(sessionID) ?? false;
    const settings = policy(server);
    if (
      releaseOpened(target, {
        id,
        // A session being opened is wanted, like the one on screen.
        selected: selected || previewSelected || id === incomingID,
        deleted,
        refused,
      }) || deleted || !selected && !previewSelected && refused
    ) {
      resources.get(id)?.owner.temperature("cold", false);
      return;
    }
    if (
      settings && !previewSelected &&
      (selected || retained || attention || scopeWarm.has(id) ||
        opened.has(id) || id === incomingID)
    ) {
      resource(target).temperature(selected ? "screen" : "warm", !!retained);
    } else if (previewSelected || (selected && !settings)) {
      // Paint cached bodies before welcome supplies a live read policy.
      const cache = o.localCache?.(server);
      if (cache) {
        if (cache.principal) principals.set(server, cache.principal);
        const hit = cache.transcript(sessionID);
        if (hit?.items.length) {
          resource(target).seedCachedPreview?.(hit, true);
        } else {
          const owner = resource(target);
          const expectedPrincipal = cache.principal;
          void cache.loadTranscript(sessionID).then((loaded) => {
            if (
              stopped || !loaded?.items.length ||
              cache.principal !== expectedPrincipal ||
              !(
                (demand.selected && key(demand.selected) === id &&
                  !policy(server)) ||
                (demand.previewSelected && key(demand.previewSelected) === id)
              )
            ) return;
            owner.seedCachedPreview?.(loaded, true);
          });
        }
      }
    } else resources.get(id)?.owner.temperature("cold", false);
  };
  const attachServer = (server: string) => {
    if (stopped || supervision.has(server)) return;
    const entities = o.entities?.(server);
    if (!entities) return;
    const retained = new Set<string>(),
      eligible = new Map<string, SupervisionEntity>(),
      arrived = new Map<string, number>(),
      liveFinishes = new Set<string>(),
      pending = new Set<string>();
    const prefix = entityKey("session", "");
    let baseline = false, scheduled = false, arrivalSeq = 0;
    const syncCandidate = (
      id: string,
      value: SupervisionEntity | undefined,
    ) => {
      const keep = entityRetainsTranscript(value) &&
        !o.entry(server, id)?.deleted &&
        verdicts.refused({ sidecarId: server, sessionID: id }) === undefined;
      if (keep) {
        const prev = eligible.get(id);
        eligible.set(id, value);
        if (
          value.state === "finished" &&
          (prev?.state !== "finished" || prev.terminal !== value.terminal)
        ) {
          arrived.set(id, ++arrivalSeq);
        }
        if (value.terminalOrigin === "live") liveFinishes.add(id);
        else if (value.terminalOrigin === "historical") liveFinishes.delete(id);
      } else {
        eligible.delete(id);
        arrived.delete(id);
        liveFinishes.delete(id);
      }
    };
    const update = (keys: readonly string[] | "all") => {
      if (keys === "all") baseline = true;
      else {
        for (const k of keys) {
          if (k.startsWith(prefix)) pending.add(k.slice(prefix.length));
        }
      }
      if (scheduled || (!baseline && !pending.size)) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (
          stopped || supervision.get(server)?.retained !== retained ||
          entities.isStale
        ) {
          baseline = false;
          pending.clear();
          return;
        }
        if (baseline) {
          const seen = new Set<string>();
          for (const entity of entities.values()) {
            if (entity.kind !== "session") continue;
            seen.add(entity.id);
            syncCandidate(entity.id, entity);
          }
          for (const id of [...eligible.keys()]) {
            if (!seen.has(id)) syncCandidate(id, undefined);
          }
        } else {
          for (const id of pending) {
            syncCandidate(id, entities.get(entityKey("session", id)));
          }
        }
        const next = selectSupervisionRetained(eligible.values(), {
          maxFinished: MAX_WARM_FINISHED,
          arrivedOrder: arrived,
          liveFinishes,
        });
        const changed: BodyTarget[] = [];
        for (const id of [...retained]) {
          if (!next.has(id)) {
            retained.delete(id);
            changed.push({ sidecarId: server, sessionID: id });
          }
        }
        for (const id of next) {
          if (!retained.has(id)) {
            retained.add(id);
            changed.push({ sidecarId: server, sessionID: id });
          }
        }
        baseline = false;
        pending.clear();
        applying = true;
        try {
          for (const target of changed) applyTemperature(target);
        } finally {
          applying = false;
        }
        if (changed.length) pump();
        scheduleIdlePrefetch(server);
      });
    };
    const releaseChanges = entities.observeChanges(update);
    const releaseTransitions = entities.subscribe?.((transition) => {
      if (!transition.key.startsWith(prefix)) return;
      const id = transition.key.slice(prefix.length);
      if (transition.to === "finished" && transition.origin === "live") {
        liveFinishes.add(id);
      } else if (transition.to !== "finished") {
        liveFinishes.delete(id);
      }
    });
    const release = () => {
      releaseChanges();
      releaseTransitions?.();
    };
    supervision.set(server, { retained, eligible, liveFinishes, release });
    update("all");
  };
  const reconcile = () => {
    if (stopped) return;
    if (timer !== undefined) clock.clear(timer);
    timer = undefined;
    const now = clock.now(), warm = new Map<string, BodyTarget>();
    priorities.clear();
    let deadline = Infinity;
    for (const [id, scope] of scopes) {
      const settings = policy(scope.ref.sidecarId);
      if (!settings) continue;
      const activeScope = demand.scope && scopeKey(demand.scope) === id;
      const cool = scope.interaction === undefined
        ? -Infinity
        : scope.interaction + settings.coolms;
      const preload = scope.preload === undefined
        ? -Infinity
        : scope.preload + settings.preloadms;
      if (preload <= now) {
        scope.preload = undefined;
        scope.trigger = undefined;
      }
      if (activeScope || cool > now || preload > now) {
        for (const target of scope.targets) {
          const id = key(target);
          priorities.set(id, Math.min(rank(id), -(scope.interaction ?? 0)));
        }
        if (scope.trigger && scope.preload !== undefined) {
          priorities.set(scope.trigger, -Number.MAX_VALUE);
        }
        for (const target of scope.targets) warm.set(key(target), target);
        if (!activeScope) {
          deadline = Math.min(deadline, Math.max(cool, preload));
        }
      }
    }
    scopeWarm = new Map(warm);
    for (const [id, { target }] of opened) {
      warm.set(id, target);
      priorities.set(id, Math.min(rank(id), Number.MAX_VALUE));
    }
    for (const [sidecarId, { retained }] of supervision) {
      for (const sessionID of retained) {
        const target = { sidecarId, sessionID };
        const id = key(target);
        warm.set(id, target);
      }
    }
    for (const [sidecarId, list] of attentionSessions) {
      for (const [index, sessionID] of list.entries()) {
        const target = { sidecarId, sessionID };
        const id = key(target);
        warm.set(id, target);
        priorities.set(
          id,
          Math.min(rank(id), -Number.MAX_SAFE_INTEGER + index),
        );
      }
    }
    if (demand.selected && selectedID) {
      warm.set(selectedID, demand.selected);
      priorities.set(selectedID, -Infinity);
    }
    if (demand.incoming && incomingID) {
      warm.set(incomingID, demand.incoming);
      priorities.set(incomingID, -Infinity);
    }
    const previewID = demand.previewSelected && key(demand.previewSelected);
    if (demand.previewSelected && previewID && !warm.has(previewID)) {
      warm.set(previewID, demand.previewSelected);
      priorities.set(previewID, -Infinity);
    }
    const ordered = [...warm].sort(([a], [b]) => rank(a) - rank(b));
    applying = true;
    try {
      for (const [, target] of ordered) applyTemperature(target);
      for (const [id, value] of resources) {
        if (!warm.has(id)) value.owner.temperature("cold", false);
      }
    } finally {
      applying = false;
    }
    if (Number.isFinite(deadline) && deadline > now) {
      timer = clock.set(reconcile, deadline - now);
    }
    pump();
  };
  return {
    created(sidecarId, receipt) {
      if (!stopped) {
        const target = { sidecarId, sessionID: receipt.id };
        createdReceipts.set(key(target), receipt);
        resource(target).created(receipt);
      }
    },
    createdInfo(target) {
      return createdReceipts.get(key(target));
    },
    attachServer,
    projectsChanged(server) {
      if (stopped) return;
      applying = true;
      try {
        for (const { target } of resources.values()) {
          if (target.sidecarId === server) applyTemperature(target);
        }
      } finally {
        applying = false;
      }
      pump();
    },
    setDemand(value) {
      if (stopped) return;
      const previous = demand;
      demand = value;
      selectedID = value.selected && key(value.selected);
      incomingID = value.incoming && key(value.incoming);
      foreground = value.incoming ?? value.selected;
      foregroundID = incomingID ?? selectedID;
      if (value.selected) retainOpened(value.selected);
      if (value.scope) {
        const id = scopeKey(value.scope), existing = scopes.get(id);
        const changed = !previous.scope || scopeKey(previous.scope) !== id ||
          (previous.selected && value.selected &&
            key(previous.selected) !== key(value.selected));
        scopes.set(id, {
          ...existing,
          ref: value.scope,
          targets: value.sessions,
          ...(changed ? { interaction: clock.now() } : {}),
        });
      }
      reconcile();
      const touched = new Set<string>();
      if (value.selected) touched.add(value.selected.sidecarId);
      if (value.incoming) touched.add(value.incoming.sidecarId);
      if (value.scope) touched.add(value.scope.sidecarId);
      if (previous.selected) touched.add(previous.selected.sidecarId);
      if (previous.incoming) touched.add(previous.incoming.sidecarId);
      if (previous.scope) touched.add(previous.scope.sidecarId);
      for (const server of touched) scheduleIdlePrefetch(server, true);
    },
    interact(ref) {
      if (stopped) return;
      const scope = scopes.get(scopeKey(ref));
      if (scope) {
        scope.interaction = clock.now();
        reconcile();
      }
      scheduleIdlePrefetch(ref.sidecarId, true);
    },
    preload(target, ref, sessions) {
      if (stopped || o.entry(target.sidecarId, target.sessionID)?.deleted) {
        return;
      }
      const id = scopeKey(ref), existing = scopes.get(id);
      scopes.set(id, {
        ...existing,
        ref,
        targets: [target, ...sessions.filter((t) => key(t) !== key(target))],
        preload: clock.now(),
        trigger: key(target),
      });
      reconcile();
    },
    get: (target) => resources.get(key(target))?.owner,
    restoreTarget: resource,
    snapshotPage: (target, before, signal, scope) =>
      resource(target).snapshotPage(before, signal, scope),
    receive(server, frame, accepted) {
      if (stopped || !accepted) return;
      if (frame.t === "welcome") {
        formsRevisions.delete(server);
        attachServer(server);
      }
      const requests = o.connection(server).attention;
      if (frame.t === "content" && isAttentionOp(frame.event)) {
        requests.receive(frame.event);
      }
      if (
        frame.t === "forms.pending" &&
        shouldApplyFormsPendingRevision(
          formsRevisions.get(server),
          frame.revision,
        )
      ) {
        if (frame.revision !== undefined) {
          formsRevisions.set(server, frame.revision);
        }
        requests.replace("form", frame.requests);
      }
      const indexed = frame.t === "index.snapshot" || frame.t === "index.patch";
      if (indexed) {
        requests.retireSessions((id) => !!o.entry(server, id)?.deleted);
      }
      const reduced = indexed ? o.changes?.(server) : undefined;
      const changes = indexed && reduced?.revision === frame.rev
        ? reduced
        : undefined;
      const ids = changes && new Set(changes.ids);
      if (frame.t === "welcome") {
        const nextPrincipal = frame.requests?.principal;
        const prevPrincipal = principals.get(server);
        if (
          nextPrincipal !== undefined && prevPrincipal !== undefined &&
          prevPrincipal !== nextPrincipal
        ) {
          releasePrincipal(server);
        }
        if (nextPrincipal !== undefined) principals.set(server, nextPrincipal);
        policies.set(server, messagePolicy(frame.messages));
      }
      if (frame.t === "inbox.snapshot") {
        const entities = o.entities?.(server);
        const list = selectAttentionWarm(frame.inbox.attention ?? [], {
          maxFinished: MAX_WARM_FINISHED,
          entity: (id) => entities?.get(entityKey("session", id)),
          entry: (id) => o.entry(server, id),
          liveFinishes: supervision.get(server)?.liveFinishes,
        });
        if (list.length) {
          attentionSessions.set(server, list);
          attentionSet.set(server, new Set(list));
        } else {
          attentionSessions.delete(server);
          attentionSet.delete(server);
        }
      }
      if (
        frame.t === "transcript.resume" ||
        frame.t === "content.head" ||
        (frame.t === "transcript.invalidated" &&
          frame.sessionID !== undefined) ||
        (frame.t === "content" && !isAttentionOp(frame.event))
      ) {
        resources.get(sessionKey(server, frame.sessionID!))?.owner.receive(
          server,
          frame,
        );
        if (frame.t === "content.head") scheduleIdlePrefetch(server);
      } else {for (
          const value of indexed
            ? resources.values()
            : [...resources].sort(([a], [b]) => rank(a) - rank(b)).map((
              [, value],
            ) => value)
        ) {
          if (
            value.target.sidecarId === server &&
            (!ids || value.owner.usesMetadata(ids))
          ) value.owner.receive(server, frame);
        }}
      if (
        frame.t === "welcome" || frame.t === "inbox.snapshot" ||
        (indexed && (!changes || changes.structural))
      ) reconcile();
      else if (frame.t === "transcript.resume") pump();
      if (frame.t === "welcome" || frame.t === "transcript.resume") {
        scheduleIdlePrefetch(server);
      }
    },
    clearCachedPreviews,
    flushCache() {
      for (const { owner } of resources.values()) owner.flushCache?.();
    },
    removeServer(server) {
      cancelIdlePrefetch(server);
      foregrounds.delete(server);
      for (const [id, { target }] of opened) {
        if (target.sidecarId === server) dropOpened(id);
      }
      supervision.get(server)?.release();
      supervision.delete(server);
      attentionSessions.delete(server);
      attentionSet.delete(server);
      principals.delete(server);
      formsRevisions.delete(server);
      activeAttention.delete(server);
      activeSelected.delete(server);
      for (const [id, value] of resources) {
        if (value.target.sidecarId === server) {
          value.owner.stop();
          resources.delete(id);
          createdReceipts.delete(id);
        }
      }
      for (const [id, scope] of scopes) {
        if (scope.ref.sidecarId === server) scopes.delete(id);
      }
      policies.delete(server);
      if (
        demand.scope?.sidecarId === server ||
        demand.selected?.sidecarId === server ||
        demand.incoming?.sidecarId === server
      ) {
        demand = { sessions: [] };
        selectedID = incomingID = foregroundID = undefined;
        foreground = undefined;
      }
      reconcile();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      for (const state of supervision.values()) state.release();
      supervision.clear();
      attentionSessions.clear();
      attentionSet.clear();
      principals.clear();
      formsRevisions.clear();
      activeAttention.clear();
      activeSelected.clear();
      scopeWarm.clear();
      for (const id of opened.keys()) dropOpened(id);
      if (timer !== undefined) clock.clear(timer);
      for (const handle of prefetchTimers.values()) clock.clear(handle);
      prefetchTimers.clear();
      for (const value of resources.values()) value.owner.stop();
      resources.clear();
      createdReceipts.clear();
      scopes.clear();
      policies.clear();
      priorities.clear();
      queued.clear();
      foregrounds.clear();
    },
  };
}
