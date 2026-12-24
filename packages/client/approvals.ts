// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { ReadState } from "./collection-state.ts";
import type { CatalogState } from "./catalog-resource.ts";
import {
  type ApprovalDecision,
  type ApprovalSnapshot,
  canAutoApprove,
  type CreatedSessionApproval,
  isSessionID,
  type PermissionActivityPage,
  type PermissionPreview,
  type ProjectEditTarget,
  randomID,
  type ServerFrame,
  type SessionLookup,
} from "@otk/protocol";
import type { InboxRpc } from "./inbox.ts";
import {
  advanceIntent,
  type IntentFlight,
  publishIntent,
  stageStoredIntent,
} from "./publish-intent.ts";
import type { ChoiceAdmission, ClientIntent } from "./requests.ts";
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
  policy(sessionID: string): ApprovalPolicy;
  policyReady(sessionID: string): boolean;
  adoptCreatedPolicy(sessionID: string, approval: CreatedSessionApproval): void;
  canEnable(sessionID: string): boolean;
  activityFor(sessionID: string): ApprovalState["activity"];
  setAuto(sessionID: string, enabled: boolean | null): void;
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

type ApprovalChoice = boolean | null;
type Choice = {
  value: ApprovalChoice;
  intent: ClientIntent;
  admission?: ChoiceAdmission;
};
type Flight = Choice & {
  started?: true;
  scheduled?: true;
  restored?: true;
  revision?: number;
  epoch?: number;
};
type Pair = IntentFlight<Flight>;

export interface ApprovalPolicy {
  on: boolean;
  selected: ApprovalChoice;
  requested?: { choice: ApprovalChoice; on: boolean };
}

export function approvalPolicy(
  snapshot: ApprovalSnapshot,
  id: string,
  requested?: ApprovalChoice,
  placed?: CreatedSessionApproval,
): ApprovalPolicy {
  const decision = snapshot.decisions?.[id];
  const initial = decision === undefined ? placed : undefined;
  const on = decision?.enabled ?? initial?.effective ?? false;
  return {
    on,
    selected: decision?.scope === "session" ? on : initial?.selected ?? null,
    ...(requested !== undefined && {
      requested: {
        choice: requested,
        on: requested ?? snapshot.projectFallbacks?.[id] ??
          (initial
            ? initial.projectEnabled === true
            : decision?.scope !== "session" && on),
      },
    }),
  };
}

/** An explicit draft choice is known even when the native project is not. */
export function draftApprovalPolicy(
  preview: CatalogState<PermissionPreview>,
  override?: boolean,
): ApprovalPolicy & { ready: boolean; unresolved?: string } {
  if (override !== undefined) {
    return { on: override, selected: override, ready: true };
  }
  const inherited = preview.tag === "ready" ? preview.value : undefined;
  if (inherited?.ready) {
    return { on: inherited.effective, selected: null, ready: true };
  }
  const unresolved = inherited?.unresolved ??
    (preview.tag === "failed"
      ? "The project permission setting is unavailable."
      : "Waiting for the project permission setting.");
  return { on: false, selected: null, ready: false, unresolved };
}

function confirms(
  snapshot: ApprovalSnapshot,
  id: string,
  choice: ApprovalChoice,
): boolean {
  const decision = snapshot.decisions?.[id];
  return !!decision &&
    (choice === null
      ? decision.scope !== "session"
      : decision.scope === "session" && decision.id === id &&
        decision.enabled === choice);
}

/** Revisions count from zero in each server process. A choice that crossed a
 * reconnect can hold an older process's higher receipt, so the snapshot's
 * confirmation settles it without comparing counters. */
export function choiceSettled(
  flight: Pick<Flight, "restored" | "started" | "revision" | "epoch">,
  epoch: number,
  revision: number,
  proved: boolean,
): boolean {
  if (
    flight.restored && proved &&
    (!flight.started || flight.revision !== undefined)
  ) return true;
  return flight.revision !== undefined &&
    (flight.epoch === undefined || flight.epoch === epoch) &&
    revision >= flight.revision && (proved || revision > flight.revision);
}

function restoreChoice(
  value: unknown,
  clientID: string,
  principal?: string,
): Flight {
  const choice = value as Choice;
  if (
    !choice || (choice.value !== null && typeof choice.value !== "boolean") ||
    choice.intent?.clientID !== clientID ||
    typeof choice.intent.key !== "string" ||
    (choice.admission &&
      (typeof choice.admission.window !== "string" ||
        choice.admission.principal !== principal))
  ) {
    throw new TypeError("Invalid saved approval choice");
  }
  return {
    value: choice.value,
    intent: choice.intent,
    admission: choice.admission,
    restored: true,
  };
}

interface ApprovalCustody {
  storage: Storage | null;
  key: string;
  clientID: string;
  principal(): string | undefined;
  intent(): ClientIntent;
  failed(id: string | undefined, cause: unknown): void;
  check?: Pick<import("./requests.ts").RequestTracker, "stageStorage">;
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
  custody?: ApprovalCustody,
): ApprovalModel {
  const revision = factory({ value: 0 });
  let value: ApprovalState = {
    ready: false,
    snapshot: { enabled: [], revision: -1 },
    activity: { tag: "loading" },
  };
  let epoch = 0, activityRevision = 0, stopped = false;
  let lastPrincipal = custody?.principal();
  const choices = new Map<string, Pair>();
  const placed = new Map<string, CreatedSessionApproval>();
  const retained = new Map<
    string,
    { id: string; pair: Pair; parked?: boolean }
  >();
  let storageKey: string | undefined;
  const standaloneID = custody ? undefined : randomID();
  function remember() {
    if (!custody || !storageKey) return;
    if (!custody.storage) throw new Error("Browser storage is unavailable");
    if (!choices.size && !retained.size) custody.storage.removeItem(storageKey);
    else {
      const durable = ({ value, intent, admission }: Flight) => ({
        value,
        intent,
        admission,
      });
      custody.storage.setItem(
        storageKey,
        JSON.stringify(
          [
            ...[...choices].map(([id, pair]) => ({ id, pair, parked: false })),
            ...[...retained.values()].map((entry) => ({
              ...entry,
              parked: entry.parked || choices.has(entry.id),
            })),
          ].map((
            { id, pair, parked },
          ) => [
            id,
            durable(pair.flight),
            pair.queued && durable(pair.queued),
            ...(parked ? [true] : []),
          ]),
        ),
      );
    }
  }
  function keepChoice(id: string) {
    try {
      remember();
    } catch (cause) {
      custody?.failed(id, cause);
    }
  }
  function loadChoices() {
    if (!custody) return;
    const principal = custody.principal();
    const key = JSON.stringify([custody.key, custody.clientID, principal]);
    if (key === storageKey) return;
    choices.clear();
    retained.clear();
    storageKey = key;
    let records: unknown[][];
    try {
      records = parseJson(custody.storage?.getItem(key) ?? "[]");
      if (!Array.isArray(records) || !records.every(Array.isArray)) {
        throw new TypeError("Invalid saved approval choices");
      }
    } catch (cause) {
      custody.failed(undefined, cause);
      return;
    }
    for (const [id, flight, queued, parked] of records) {
      if (!isSessionID(id)) continue;
      try {
        const pair = {
          flight: restoreChoice(flight, custody.clientID, principal),
          ...(queued != null &&
            { queued: restoreChoice(queued, custody.clientID, principal) }),
        };
        const intentKey = pair.flight.intent.key;
        retained.set(intentKey, { id, pair, parked: parked === true });
        if (parked === true) continue;
        stageStoredIntent(
          custody.check,
          () => ({ method: "permission.auto", sessionID: id }),
          pair,
          (active, keep) => {
            if (stopped || key !== storageKey) return;
            if (keep || choices.has(id)) {
              retained.set(intentKey, { id, pair, parked: true });
            } else {
              retained.delete(intentKey);
              if (active) {
                choices.set(id, active);
              }
            }
            settleChoices(value.snapshot);
            keepChoice(id);
            publish({});
            pumpChoices();
          },
        );
      } catch (cause) {
        custody.failed(id, cause);
      }
    }
  }
  function finishChoice(id: string, pair: Pair, cause?: unknown) {
    if (!advanceIntent(choices, id, pair, (_id, choice) => choice)) return;
    keepChoice(id);
    publish({});
    if (cause !== undefined && !pair.queued) custody?.failed(id, cause);
    pumpChoices();
  }
  function settleChoices(snapshot: ApprovalSnapshot) {
    for (const id of choices.keys()) {
      for (let pair = choices.get(id); pair; pair = choices.get(id)) {
        const { flight } = pair;
        const proved = confirms(snapshot, id, flight.value);
        if (!choiceSettled(flight, epoch, snapshot.revision, proved)) break;
        advanceIntent(choices, id, pair, (_id, choice) => choice);
        keepChoice(id);
      }
    }
  }
  function pumpChoices() {
    if (stopped || !value.ready) return;
    for (const [id, pair] of choices) {
      const { flight } = pair;
      if (
        flight.scheduled || flight.started ||
        flight.restored && !value.snapshot.decisions?.[id] &&
          value.snapshot.projectFallbacks?.[id] === undefined
      ) continue;
      flight.scheduled = true;
      queueMicrotask(() => {
        flight.scheduled = undefined;
        if (stopped || choices.get(id) !== pair) return;
        if (!value.ready) return;
        flight.started = true;
        void sendChoice(id, pair);
      });
    }
  }
  async function sendChoice(id: string, pair: Pair) {
    const { flight } = pair;
    const sendEpoch = epoch;
    try {
      const receipt = await rpc.call(
        "permission.auto",
        { sessionID: id, enabled: flight.value },
        custody
          ? {
            intent: flight.intent,
            presentation: "feature-owned",
            choice: {
              admission: flight.admission,
              dispatched(admission) {
                flight.admission = admission;
                keepChoice(id);
              },
            },
          }
          : undefined,
      );
      if (choices.get(id) !== pair || sendEpoch !== epoch) return;
      flight.revision = receipt.revision;
      flight.epoch = sendEpoch;
      settleChoices(value.snapshot);
      publish({});
      pumpChoices();
    } catch (cause) {
      if (choices.get(id) !== pair || sendEpoch !== epoch) return;
      finishChoice(id, pair, cause);
    }
  }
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
    for (const id of placed.keys()) {
      if (
        snapshot.decisions?.[id] ||
        snapshot.projectFallbacks?.[id] !== undefined
      ) {
        placed.delete(id);
      }
    }
    settleChoices(snapshot);
    publish({ ready: true, snapshot });
    pumpChoices();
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
    policy(id) {
      const pair = choices.get(id);
      return approvalPolicy(
        model.state.snapshot,
        id,
        (pair?.queued ?? pair?.flight)?.value,
        placed.get(id),
      );
    },
    policyReady(id) {
      return model.state.ready || placed.has(id);
    },
    adoptCreatedPolicy(id, approval) {
      if (
        stopped || value.snapshot.decisions?.[id] ||
        value.snapshot.projectFallbacks?.[id] !== undefined
      ) return;
      placed.set(id, approval);
      publish({});
    },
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
        const nextPrincipal = frame.requests?.principal;
        const nextKey = custody
          ? JSON.stringify([custody.key, custody.clientID, custody.principal()])
          : undefined;
        const principalChanged =
          (lastPrincipal !== undefined && nextPrincipal !== undefined &&
            nextPrincipal !== lastPrincipal) ||
          (custody !== undefined && storageKey !== undefined &&
            nextKey !== storageKey);
        if (nextPrincipal !== undefined) lastPrincipal = nextPrincipal;
        else if (custody) lastPrincipal = custody.principal();
        if (principalChanged) {
          placed.clear();
          choices.clear();
          retained.clear();
        } else {
          for (const pair of choices.values()) {
            // A choice sent before this welcome can still be answered with a
            // revision counted by the previous server process.
            if (pair.flight.started) pair.flight.restored = true;
            pair.flight.started = undefined;
            pair.flight.scheduled = undefined;
            pair.flight.revision = undefined;
            pair.flight.epoch = undefined;
          }
        }
        loadChoices();
        running?.controller.abort();
        running = undefined;
        publish({
          ready: false,
          ...(principalChanged
            ? { snapshot: { enabled: [], revision: -1 } }
            : {}),
          activity: {
            tag: "loading",
            sessionID: value.activity.sessionID,
            value: principalChanged ? undefined : value.activity.value,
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
    setAuto(sessionID, enabled) {
      if (stopped || !value.ready) {
        throw new Error("Session approvals are unavailable");
      }
      const previous = choices.get(sessionID);
      const saved = previous && { ...previous };
      try {
        publishIntent(choices, [[sessionID, {
          value: enabled,
          intent: custody?.intent() ??
            { clientID: standaloneID!, key: randomID() },
        }]], {
          admit: (_id, choice) => choice,
          remember,
          publish: () => publish({}),
          pump: pumpChoices,
        });
      } catch (cause) {
        if (saved) choices.set(sessionID, saved);
        else choices.delete(sessionID);
        throw cause;
      }
    },
    project: ({ directory, projectID }, signal) =>
      rpc.call("permission.project.get", { directory, projectID }, {
        signal,
        presentation: "background",
      }),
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
      choices.clear();
      placed.clear();
      epoch++;
      running?.controller.abort();
      running = undefined;
      leases.clear();
      publish({ activity: { tag: "loading" } });
    },
  };
  return model;
}
