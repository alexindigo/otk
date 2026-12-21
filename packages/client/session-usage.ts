// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { canonicalRequest, derivedValue } from "@otk/protocol";
import {
  compareTranscriptVersion,
  type ContentClock,
  type ContentOp,
  type IndexEntry,
  type ModelCatalog,
  type ServerFrame,
  transcriptInvalidationOwner,
  type TranscriptVersion,
  type TurnUsageDetail,
  usageHeader,
  UsageLedger,
  type UsageMessage,
  type UsageTool,
  usageTool,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import {
  type FailureValue,
  failureValue,
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import type { SidecarConnection } from "./connection.ts";
import { type ClientIndex, createIndex } from "./index.ts";
import { createTurnPricing, type TurnUsage } from "./usage.ts";

export interface UsageTarget {
  sidecarId: string;
  sessionID: string;
  turnID: string;
}
export const usageKey = (target: UsageTarget): string =>
  JSON.stringify([target.sidecarId, target.sessionID, target.turnID]);
type DetailOp = { message: UsageMessage; restart?: boolean } | {
  remove: string;
} | {
  messageID: string;
  tool: UsageTool;
} | { messageID: string; removeTool: string };
function detailOp(event: ContentOp, turnID: string): DetailOp | undefined {
  if (
    event.op === "message.upsert" && event.message.role === "assistant"
  ) {
    return (event.message.replyTo ?? event.message.id) === turnID
      ? { message: usageHeader(event.message), restart: event.restart }
      : { remove: event.message.id };
  }
  if (event.op === "message.remove") return { remove: event.messageID };
  if (event.op === "part.upsert") {
    const tool = usageTool(event.part);
    if (tool) return { messageID: event.messageID, tool };
  }
  if (event.op === "part.remove") {
    return { messageID: event.messageID, removeTool: event.partID };
  }
}
export interface UsageState {
  entries: Record<
    string,
    { value?: TurnUsageDetail; loading: boolean; error?: FailureValue }
  >;
}
export interface SessionUsageOwner {
  readonly state: UsageState;
  subscribe(listener: (state: UsageState) => void): () => void;
  get(target: UsageTarget): TurnUsageDetail | undefined;
  priced(target: UsageTarget, catalog?: ModelCatalog): TurnUsage | undefined;
  error(target: UsageTarget): FailureValue | undefined;
  load(target: UsageTarget, refresh?: boolean): Promise<void>;
  retain(target: UsageTarget): () => void;
  removeServer(sidecar: string): void;
  receive(sidecar: string, frame: ServerFrame): void;
  stop(): void;
}
/** Only explicit turn-detail consumers acquire metadata. Footer summaries remain index-owned. */
export function createSessionUsage(
  connection: (id: string) => SidecarConnection,
  factory: StateFactory = createState,
  metadata?: (target: UsageTarget) => IndexEntry | undefined,
  reportOperation?: OperationReportPort,
): SessionUsageOwner {
  const state: UsageState = { entries: {} };
  const binding = factory({ revision: 0 });
  let stopped = false, index: ClientIndex | undefined;
  const indexed = (target: UsageTarget) =>
    metadata
      ? metadata(target)
      : index?.get(target.sidecarId, target.sessionID);
  interface Demand {
    summary?: string;
    witness?: string;
  }
  // Usage summaries cross independent wire/store producers. Compare their JSON
  // values, not producer property insertion order or framework object identity.
  const summaryKey = (value: unknown): string | undefined =>
    value === undefined
      ? undefined
      : canonicalRequest(parseJson(JSON.stringify(value)));
  const demand = (target: UsageTarget): Demand => {
    const result = indexed(target)?.digest.turns[target.turnID];
    return {
      summary: summaryKey(derivedValue(result)),
      witness: result?.state === "known"
        ? JSON.stringify([result.witness.source, result.witness.revision])
        : undefined,
    };
  };
  interface Resource {
    target: UsageTarget;
    ledger?: UsageLedger;
    value?: TurnUsageDetail;
    positions: Map<string, number>;
    price: ReturnType<typeof createTurnPricing>;
    leases: number;
    pending?: Promise<void>;
    controller?: AbortController;
    clock?: ContentClock;
    owner?: string;
    minimum?: TranscriptVersion;
    retriedVersion?: TranscriptVersion;
    events: { event: DetailOp; seq?: number; epoch?: string }[];
    bytes: number;
    overflow: boolean;
    again: boolean;
    summary?: string;
    pendingDemand?: Demand;
    refreshDemand?: Demand;
    retry?: ReturnType<typeof setTimeout>;
    retireFailure?: () => void;
  }
  const resources = new Map<string, Resource>();
  const notify = () =>
    binding.update((draft) => {
      draft.revision++;
    });
  const publish = (
    key: string,
    resource: Resource,
    loading = false,
    error?: FailureValue,
  ) => {
    state.entries[key] = { value: resource.value, loading, error };
    notify();
  };
  const ensure = (target: UsageTarget) => {
    const key = usageKey(target);
    let resource = resources.get(key);
    if (!resource) {
      resource = {
        target: { ...target },
        positions: new Map(),
        price: createTurnPricing(),
        leases: 0,
        events: [],
        bytes: 0,
        overflow: false,
        again: false,
        owner: indexed(target)?.owner,
        summary: demand(target).summary,
      };
      resources.set(key, resource);
      let unleased = [...resources.values()].filter((item) =>
        !item.leases
      ).length;
      for (const [oldKey, item] of resources) {
        if (unleased <= 32) break;
        if (!item.leases && oldKey !== key) {
          remove(oldKey);
          unleased--;
        }
      }
    }
    return resource;
  };
  const apply = (ledger: UsageLedger, event: DetailOp) => {
    if ("message" in event) return ledger.upsert(event.message, event.restart);
    if ("remove" in event) return ledger.remove(event.remove);
    if ("tool" in event) return ledger.tool(event.messageID, event.tool);
    return ledger.removeTool(event.messageID, event.removeTool);
  };
  const updated = (resource: Resource, event: DetailOp) => {
    if (!resource.ledger || !resource.value) return;
    const change = apply(resource.ledger, event);
    if (!change?.turns.length) return;
    const calls = [...resource.value.calls];
    // Native aggregate timing is a witness over these accepted calls, not a
    // resource-lifetime decoration. Metadata-only refreshes do not change it.
    let timingChanged = "message" in event && event.restart === true;
    const evidence = (call: UsageMessage) =>
      JSON.stringify([call.turnID, call.completed, call.time, call.timing]);
    const reindex = () => {
      resource.positions = new Map(calls.map((call, i) => [call.id, i]));
    };
    for (const id of change.calls.remove) {
      const at = resource.positions.get(id);
      if (at !== undefined) {
        timingChanged = true;
        calls.splice(at, 1);
        reindex();
      }
    }
    for (const call of change.calls.upsert) {
      const at = resource.positions.get(call.id);
      if (at === undefined || evidence(calls[at]) !== evidence(call)) {
        timingChanged = true;
      }
      if (at !== undefined && calls[at].time?.start === call.time?.start) {
        calls[at] = call;
        continue;
      }
      if (at !== undefined) calls.splice(at, 1);
      let low = 0, high = calls.length;
      while (low < high) {
        const mid = (low + high) >>> 1, value = calls[mid];
        const order = (value.time?.start ?? 0) - (call.time?.start ?? 0) ||
          value.id.localeCompare(call.id);
        if (order < 0) low = mid + 1;
        else high = mid;
      }
      calls.splice(low, 0, call);
      reindex();
    }
    resource.value = {
      ...resource.value,
      clock: resource.clock ?? resource.value.clock,
      calls,
      summary: {
        ...(resource.ledger.summary(resource.target.turnID) ??
          new UsageLedger(
            resource.target.sessionID,
            [],
            resource.value.aggregation,
          ).detail(
            resource.target.turnID,
          ).summary),
        ...(!timingChanged && resource.value.summary.timing
          ? { timing: resource.value.summary.timing }
          : {}),
      },
    };
  };
  const remove = (key: string) => {
    const resource = resources.get(key);
    resource?.controller?.abort();
    clearTimeout(resource?.retry);
    resources.delete(key);
    delete state.entries[key];
    notify();
  };
  const schedule = (resource: Resource) => {
    const policy = connection(resource.target.sidecarId).messages;
    if (!policy || !resource.leases || resource.retry !== undefined) return;
    resource.retry = setTimeout(() => {
      resource.retry = undefined;
      if (resources.get(usageKey(resource.target)) === resource) {
        void load(resource.target, true);
      }
    }, policy.retryms);
  };
  const load = (target: UsageTarget, refresh = false): Promise<void> => {
    if (
      stopped || indexed(target)?.deleted ||
      !connection(target.sidecarId).supports("usage")
    ) return Promise.resolve();
    const key = usageKey(target), resource = ensure(target);
    if (resource.pending) {
      if (refresh) {
        const requested = demand(target);
        resource.refreshDemand = (
            requested.summary !== resource.pendingDemand?.summary ||
            requested.witness !== resource.pendingDemand?.witness
          )
          ? requested
          : undefined;
      }
      return resource.pending;
    }
    if (resource.value && !refresh) return Promise.resolve();
    clearTimeout(resource.retry);
    resource.retry = undefined;
    const abort = resource.controller = new AbortController();
    resource.events = [];
    resource.bytes = 0;
    resource.overflow = false;
    const admitted = resource.minimum;
    const admittedDemand = resource.pendingDemand = demand(target);
    resource.refreshDemand = undefined;
    const work = Promise.resolve().then(async () => {
      try {
        const value = await connection(target.sidecarId).rpc.call("usage.get", {
          sessionID: target.sessionID,
          turnID: target.turnID,
        }, abort.signal);
        if (resources.get(key) !== resource || abort.signal.aborted) return;
        if (
          resource.minimum &&
          compareTranscriptVersion(value.version, resource.minimum) < 0
        ) {
          if (
            !resource.retriedVersion ||
            compareTranscriptVersion(
                resource.retriedVersion,
                resource.minimum,
              ) < 0
          ) {
            resource.retriedVersion = resource.minimum;
            resource.again = true;
            return;
          }
          throw new Error("Refreshing usage breakdown...");
        }
        if (
          value.sessionID !== target.sessionID ||
          value.turnID !== target.turnID || value.calls.some((call) =>
            call.turnID !== target.turnID
          )
        ) throw new Error("Usage detail identity mismatch");
        if (resource.overflow) throw new Error("Refreshing usage breakdown...");
        const ledger = new UsageLedger(
          value.sessionID,
          value.calls,
          value.aggregation,
        );
        const candidate = {
          ...resource,
          clock: value.clock,
          ledger,
          positions: new Map(value.calls.map((call, i) => [call.id, i])),
          value: {
            ...value,
            calls: value.calls.map((call) => ledger.call(call.id)!),
          },
        };
        for (const event of resource.events) {
          if (event.epoch && event.epoch !== value.clock.epoch) {
            throw new Error("Usage checkpoint changed");
          }
          if (event.seq === undefined || event.seq > value.clock.seq) {
            if (event.seq !== undefined && event.epoch) {
              candidate.clock = { epoch: event.epoch, seq: event.seq };
            }
            updated(candidate, event.event);
          }
        }
        resource.ledger = candidate.ledger;
        resource.value = candidate.value;
        resource.positions = candidate.positions;
        resource.clock = candidate.clock;
        resource.owner = resource.owner ?? indexed(target)?.owner;
        resource.minimum = value.version;
        resource.retireFailure?.();
        resource.retireFailure = undefined;
        publish(key, resource);
      } catch (error) {
        if (resources.get(key) === resource && !abort.signal.aborted) {
          if (admitted !== resource.minimum) {
            resource.again = true;
            return;
          }
          const failure = failureValue(error, {
            actionLabel: "Loading usage details",
            target: resource.target,
          });
          if (failure && !resource.retireFailure) {
            const retire = reportOperation?.(operationFailure(failure, {
              severity: "quiet",
            }));
            if (retire) resource.retireFailure = retire;
          }
          publish(key, resource, false, failure);
          schedule(resource);
        }
      } finally {
        if (resource.controller === abort) {
          const requested = resource.refreshDemand;
          // A second consumer shares this read. Summary publication can also be
          // covered by its response, but a newer known witness needs one successor.
          const uncovered = requested && (
            (admittedDemand.witness !== undefined &&
              requested.witness !== admittedDemand.witness) ||
            summaryKey(resource.value?.summary) !== requested.summary
          );
          resource.pending = undefined;
          resource.pendingDemand = undefined;
          resource.refreshDemand = undefined;
          resource.events = [];
          resource.bytes = 0;
          if (
            resources.get(key) === resource && (resource.again || uncovered)
          ) {
            resource.again = false;
            if (resource.retry === undefined) {
              queueMicrotask(() => void load(target, true));
            }
          }
        }
      }
    });
    resource.pending = work;
    publish(key, resource, true);
    return work;
  };
  return {
    get state() {
      void binding.state.revision;
      return state;
    },
    subscribe: (listener) => binding.subscribe(() => listener(state)),
    get(target) {
      void binding.state.revision;
      return state.entries[usageKey(target)]?.value;
    },
    priced(target, catalog) {
      void binding.state.revision;
      const resource = resources.get(usageKey(target));
      return resource?.price(resource.value, catalog);
    },
    error(target) {
      void binding.state.revision;
      return state.entries[usageKey(target)]?.error;
    },
    load,
    retain(target) {
      if (stopped || indexed(target)?.deleted) return () => {};
      const resource = ensure(target);
      resource.leases++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (
          --resource.leases === 0 &&
          resources.get(usageKey(target)) === resource
        ) remove(usageKey(target));
      };
    },
    removeServer(sidecar) {
      index?.remove(sidecar);
      for (const [key, resource] of resources) {
        if (resource.target.sidecarId === sidecar) remove(key);
      }
    },
    receive(sidecar, frame) {
      if (stopped) return;
      if (
        (frame.t === "index.snapshot" || frame.t === "index.patch") &&
        !metadata && !(index ??= createIndex()).receive(sidecar, frame)
      ) return;
      for (const [key, resource] of resources) {
        if (resource.target.sidecarId !== sidecar) continue;
        if (frame.t === "index.snapshot" || frame.t === "index.patch") {
          const entry = indexed(resource.target);
          if (!entry || entry.deleted) {
            remove(key);
            continue;
          }
          const requested = demand(resource.target);
          const changed = resource.summary !== requested.summary;
          resource.summary = requested.summary;
          if (
            resource.pending || (changed &&
              summaryKey(resource.value?.summary) !== requested.summary)
          ) {
            void load(resource.target, true);
          }
        } else if (frame.t === "transcript.invalidated") {
          const owner = transcriptInvalidationOwner(frame, {
            sessionID: resource.target.sessionID,
            instanceID: resource.owner ?? indexed(resource.target)?.owner,
          });
          if (!owner) continue;
          if (frame.reason === "owner-changed") {
            const sameOwner = owner.instanceID !== undefined &&
              resource.owner === owner.instanceID;
            if (
              sameOwner && resource.minimum &&
              compareTranscriptVersion(frame.version, resource.minimum) <= 0
            ) continue;
            resource.owner = owner.instanceID;
            resource.minimum = frame.version;
            resource.retriedVersion = undefined;
            resource.controller?.abort();
            resource.pending = undefined;
            resource.clock = undefined;
            resource.again = false;
            void load(resource.target, true);
            continue;
          }
          if (
            resource.minimum &&
            compareTranscriptVersion(frame.version, resource.minimum) <= 0
          ) continue;
          resource.minimum = frame.version;
          if (
            resource.value &&
            compareTranscriptVersion(resource.value.version, frame.version) >= 0
          ) continue;
          resource.clock = undefined;
          if (!resource.pending) void load(resource.target, true);
        } else if (frame.t === "welcome") {
          resource.minimum = undefined;
          resource.controller?.abort();
          resource.pending = undefined;
          resource.clock = undefined;
          void load(resource.target, true);
        } else if (
          frame.t === "content" && frame.sessionID === resource.target.sessionID
        ) {
          const event = detailOp(frame.event, resource.target.turnID);
          if (!event) continue;
          if (frame.clock && resource.clock) {
            if (frame.clock.epoch !== resource.clock.epoch) {
              resource.controller?.abort();
              resource.pending = undefined;
              resource.clock = undefined;
              void load(resource.target, true);
              continue;
            }
            if (frame.clock.seq <= resource.clock.seq) continue;
          }
          if (resource.pending && !resource.overflow) {
            const policy = connection(sidecar).messages;
            if (!policy) {
              resource.overflow = true;
              resource.events = [];
              continue;
            }
            const bytes =
              new TextEncoder().encode(JSON.stringify(event)).byteLength;
            if (
              resource.events.length >= policy.replayops ||
              resource.bytes + bytes > policy.replaybytes
            ) {
              // Invalidate before dropping the superseded capture. One failed read, one delayed retry.
              resource.overflow = true;
              resource.events = [];
              resource.bytes = 0;
            } else {
              resource.events.push({
                event,
                seq: frame.clock?.seq,
                epoch: frame.clock?.epoch,
              });
              resource.bytes += bytes;
            }
          }
          if (resource.value && resource.clock === undefined) continue;
          if (frame.clock) resource.clock = frame.clock;
          const previous = resource.value;
          updated(resource, event);
          if (resource.value !== previous) {
            publish(key, resource, !!resource.pending);
          }
        }
      }
    },
    stop() {
      stopped = true;
      for (const key of resources.keys()) remove(key);
      index = undefined;
    },
  };
}
