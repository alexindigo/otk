// SPDX-License-Identifier: LGPL-3.0-only
import type { ReadState } from "./collection-state.ts";
import {
  type ApprovalDecision,
  type ApprovalSnapshot,
  canAutoApprove,
  type PermissionActivityPage,
  type ProjectEditTarget,
  type ServerFrame,
  type SessionLookup,
} from "@otk/protocol";
import type { InboxRpc } from "./inbox.ts";
import { createState, type StateFactory } from "./state.ts";

export interface ApprovalState {
  ready: boolean;
  snapshot: ApprovalSnapshot;
  activity: ReadState<PermissionActivityPage> & { sessionID?: string };
}
export interface ApprovalModel {
  readonly state: ApprovalState;
  subscribe(listener: (state: ApprovalState) => void): () => void;
  receive(frame: ServerFrame): void;
  owner(sessionID: string): string | undefined;
  decision(sessionID: string): ApprovalDecision | undefined;
  canEnable(sessionID: string): boolean;
  activityFor(sessionID: string): ApprovalState["activity"];
  setAuto(sessionID: string, enabled: boolean | null): Promise<void>;
  project(
    target: ProjectEditTarget,
    signal: AbortSignal,
  ): Promise<{ enabled: boolean }>;
  setProject(
    target: ProjectEditTarget,
    enabled: boolean,
    expected: boolean,
  ): Promise<void>;
  selectActivity(sessionID: string): Promise<void>;
  retainActivity(sessionID: string): { release(): void };
  loadActivity(sessionID: string, more?: boolean): Promise<void>;
  stop(): void;
}
/** One authoritative policy/activity resource per serving sidecar, not browser policy. */
export function createApprovals(
  rpc: InboxRpc,
  lookup: SessionLookup,
  factory: StateFactory = createState,
  reportActivity?: (
    id: string,
    cause: unknown,
    retry: () => Promise<void>,
  ) => void,
): ApprovalModel {
  const revision = factory({ value: 0 });
  let value: ApprovalState = {
    ready: false,
    snapshot: { enabled: [], revision: -1 },
    activity: { tag: "loading" },
  };
  let epoch = 0, activityRevision = 0, stopped = false;
  const leases = new Map<string, Set<object>>();
  const demanded = (id: string) => !!leases.get(id)?.size;
  let running:
    | {
      id: string;
      again: boolean;
      promise: Promise<void>;
      controller: AbortController;
    }
    | undefined;
  const publish = (patch: Partial<ApprovalState>) => {
    value = { ...value, ...patch };
    revision.update((draft) => {
      draft.value++;
    });
  };
  const apply = (snapshot: ApprovalSnapshot) => {
    if (value.ready && snapshot.revision < value.snapshot.revision) return;
    const initial = !value.ready;
    publish({ ready: true, snapshot });
    const id = value.activity.sessionID;
    if (initial && id && demanded(id)) {
      if (running?.id === id) running.again = true;
      else void model.loadActivity(id);
    }
  };
  const model: ApprovalModel = {
    get state() {
      void revision.state.value;
      return value;
    },
    subscribe: (listener) => revision.subscribe(() => listener(value)),
    owner(id) {
      const decision = model.decision(id);
      return decision?.enabled ? decision.id : undefined;
    },
    decision: (id) => model.state.snapshot.decisions?.[id],
    canEnable: (id) => canAutoApprove(lookup(id)),
    activityFor(id) {
      const current = model.state.activity;
      return current.sessionID === id
        ? current
        : { sessionID: id, tag: "loading" };
    },
    receive(frame) {
      if (stopped) return;
      if (frame.t === "welcome") {
        epoch++;
        running?.controller.abort();
        running = undefined;
        publish({
          ready: false,
          activity: {
            tag: "loading",
            sessionID: value.activity.sessionID,
            value: value.activity.value,
          },
        });
      }
      if (frame.t === "approvals") apply(frame.approvals);
      if (
        frame.t === "approval.activity" && value.activity.sessionID &&
        frame.sessions.includes(value.activity.sessionID)
      ) {
        activityRevision++;
        if (demanded(value.activity.sessionID)) {
          if (running) running.again = true;
          else void model.loadActivity(value.activity.sessionID);
        }
      }
    },
    async setAuto(sessionID, enabled) {
      if (stopped || !value.ready) {
        throw new Error("Session approvals are unavailable");
      }
      await rpc.call("permission.auto", { sessionID, enabled });
    },
    project: ({ directory, projectID }, signal) =>
      rpc.call("permission.project.get", { directory, projectID }, signal),
    async setProject(target, enabled, expected) {
      await rpc.call("permission.project.set", {
        ...target,
        enabled,
        expected,
      });
    },
    selectActivity(id) {
      if (stopped) return Promise.resolve();
      if (value.activity.sessionID !== id) {
        running?.controller.abort();
        running = undefined;
        activityRevision++;
        publish({ activity: { sessionID: id, tag: "loading" } });
        return model.loadActivity(id);
      }
      return value.activity.sessionID === id
        ? running?.promise ?? Promise.resolve()
        : model.loadActivity(id);
    },
    retainActivity(id) {
      if (stopped) return { release() {} };
      const token = {};
      let current = leases.get(id);
      if (!current) leases.set(id, current = new Set());
      current.add(token);
      if (!stopped) {
        if (value.activity.sessionID !== id) void model.selectActivity(id);
        else if (current.size === 1) void model.loadActivity(id);
      }
      return {
        release() {
          if (stopped) return;
          if (!current.delete(token)) return;
          if (current.size) return;
          leases.delete(id);
          if (value.activity.sessionID !== id) return;
          activityRevision++;
          running?.controller.abort();
          running = undefined;
          publish({
            activity: { sessionID: id, tag: "loading" },
          });
        },
      };
    },
    loadActivity(id, more = false) {
      if (stopped || !value.ready || !demanded(id)) return Promise.resolve();
      if (running?.id === id) return running.promise;
      running?.controller.abort();
      const generation = epoch, snapshot = activityRevision;
      const previous = value.activity.sessionID === id
        ? value.activity.value
        : undefined;
      const before = more ? previous?.before : undefined;
      const flight = {
        id,
        again: false,
        promise: Promise.resolve(),
        controller: new AbortController(),
      };
      running = flight;
      flight.promise = Promise.resolve().then(async () => {
        try {
          if (flight.controller.signal.aborted) return;
          const result = await rpc.call("permission.activity", {
            sessionID: id,
            ...(before !== undefined ? { before } : {}),
          }, flight.controller.signal);
          if (stopped || epoch !== generation || running !== flight) return;
          if (snapshot !== activityRevision) {
            flight.again = true;
            return;
          }
          const entries = before !== undefined && previous
            ? [...previous.entries, ...result.entries]
            : result.entries;
          publish({
            activity: {
              sessionID: id,
              tag: entries.length ? "ready" : "empty",
              value: { ...result, entries },
            },
          });
        } catch (error) {
          if (!stopped && epoch === generation && running === flight) {
            const retry = () => {
              const read = value.activity;
              return read.tag === "failed" && read.cause.action?.run === retry
                ? model.loadActivity(id, before !== undefined)
                : Promise.resolve();
            };
            publish({
              activity: {
                sessionID: id,
                tag: "failed",
                value: previous,
                cause: {
                  kind: "info",
                  text: "Activity unavailable",
                  action: {
                    label: "Retry activity",
                    description:
                      "Permission activity - retry loading these events.",
                    run: retry,
                  },
                },
              },
            });
            reportActivity?.(id, error, retry);
          }
        } finally {
          if (!stopped && epoch === generation && running === flight) {
            running = undefined;
            if (flight.again) await model.loadActivity(id);
          }
        }
      });
      publish({
        activity: {
          sessionID: id,
          value: previous,
          tag: "loading",
        },
      });
      return flight.promise;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      epoch++;
      running?.controller.abort();
      running = undefined;
      leases.clear();
      publish({ activity: { tag: "loading" } });
    },
  };
  return model;
}
