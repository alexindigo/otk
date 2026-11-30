// SPDX-License-Identifier: LGPL-3.0-only
import {
  FailureCause,
  type FailureTarget,
  isCancellation,
  type ProviderAccountAction,
  type ProviderAttemptInfo,
  type ProviderDialogTarget,
  type ProviderInstanceSelector,
  type ProviderIntegration,
  type ProviderLocation,
  type ProviderStart,
  type RpcMethod,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import type { Operation } from "./requests.ts";
import type { Rpc } from "./rpc.ts";
import { RequestReleased } from "./failures.ts";
import {
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";

interface ProviderSnapshot {
  readonly visible: readonly ProviderRow[];
  readonly choices: readonly ProviderRow[];
  readonly empty: boolean;
}

export type ProviderListState =
  | { readonly tag: "first-loading" }
  | { readonly tag: "ready"; readonly value: ProviderSnapshot }
  | { readonly tag: "refreshing"; readonly lastGood?: ProviderSnapshot }
  | {
    readonly tag: "failed";
    readonly cause: unknown;
    readonly lastGood?: ProviderSnapshot;
  }
  | { readonly tag: "unsupported"; readonly reason: string };

export interface ProviderList {
  readonly state: ProviderListState;
  snapshot(): ProviderSnapshot | undefined;
  refresh(): Promise<void>;
  dispose(): void;
}

type ReportFailure = (action: RpcMethod, cause: unknown) => void;

export interface ProviderRow {
  integration: ProviderIntegration;
  active?: ProviderIntegration["connections"][number];
  otherAccounts: ProviderIntegration["connections"];
  connected: boolean;
  connectionLabel: "Connected" | "Sign-in needed" | "Not connected";
}

function providerRow(integration: ProviderIntegration): ProviderRow {
  // V2 orders the selected credential first, followed by the other accounts.
  const [active, ...otherAccounts] = integration.connections;
  const connected = integration.connections.some((account) =>
    !account.needsAuth
  );
  return {
    integration,
    active,
    otherAccounts,
    connected,
    connectionLabel: integration.mcpNeedsAuth || active?.needsAuth
      ? "Sign-in needed"
      : connected
      ? "Connected"
      : "Not connected",
  };
}

function createProviderList(
  rpc: Rpc,
  target: ProviderLocation & ProviderInstanceSelector,
  factory: StateFactory,
  fail: ReportFailure,
  unavailable?: string,
): ProviderList {
  const store = factory<{ current: ProviderListState }>({
    current: unavailable
      ? { tag: "unsupported", reason: unavailable }
      : { tag: "first-loading" },
  });
  const publish = (state: ProviderListState) =>
    store.update((s) => {
      s.current = state;
    });
  const controller = new AbortController();
  const watch = unavailable ? undefined : rpc.start(
    "providers.watch",
    target.instance === undefined ? {} : { instance: target.instance },
  );
  void watch?.result.catch((cause) => {
    if (!controller.signal.aborted) fail("providers.watch", cause);
  });
  function snapshot() {
    const state = store.state.current;
    return state.tag === "ready"
      ? state.value
      : state.tag === "refreshing" || state.tag === "failed"
      ? state.lastGood
      : undefined;
  }
  let batch: Promise<void> | undefined;
  let dirty = false;
  async function readPending() {
    while (dirty && !controller.signal.aborted) {
      dirty = false;
      const lastGood = snapshot();
      const before = store.state.current;
      if (before.tag !== "first-loading") {
        publish({ tag: "refreshing", lastGood });
      }
      let rows: ProviderIntegration[];
      try {
        rows = await rpc.call("providers.list", target, controller.signal);
      } catch (cause) {
        if (controller.signal.aborted) return;
        publish(
          dirty
            ? { tag: "refreshing", lastGood }
            : { tag: "failed", cause, lastGood },
        );
        fail("providers.list", cause);
        continue;
      }
      if (controller.signal.aborted) return;
      const choices = rows.map(providerRow);
      const visible = choices.filter((row) =>
        row.connected || row.integration.mcpNeedsAuth
      );
      const value = { choices, visible, empty: visible.length === 0 };
      publish(
        dirty
          ? { tag: "refreshing", lastGood: value }
          : { tag: "ready", value },
      );
    }
  }
  return {
    get state() {
      return store.state.current;
    },
    snapshot,
    refresh() {
      if (unavailable || controller.signal.aborted) return Promise.resolve();
      dirty = true;
      if (!batch) {
        // Install the shared settlement before publishing a reactive update.
        batch = Promise.resolve().then(async () => {
          try {
            do {
              await readPending();
            } while (dirty && !controller.signal.aborted);
          } finally {
            batch = undefined;
          }
        });
      }
      return batch;
    },
    dispose() {
      controller.abort();
      watch?.release();
    },
  };
}

interface AttemptView {
  pending: boolean;
  attempt?: ProviderAttemptInfo;
  phase: "idle" | "waiting" | "complete" | "failed" | "expired";
}
export interface ProviderSignIn {
  state: Readonly<AttemptView>;
  connect(input: ProviderStart): Promise<void>;
  complete(code: string): Promise<void>;
  dispose(): void;
}

function createProviderSignIn(
  rpc: Rpc,
  target: ProviderLocation & ProviderDialogTarget & { integrationID: string },
  changed: () => void,
  factory: StateFactory,
  fail: ReportFailure,
): ProviderSignIn {
  const store = factory<AttemptView>({
    pending: false,
    phase: "idle",
  });
  const controller = new AbortController();
  let start:
    | Operation<{ id: string; info: ProviderAttemptInfo } | null>
    | undefined;
  let id: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = (attempt: string) => {
    void rpc.call("providers.cancel", { id: attempt }).catch((cause) =>
      fail("providers.cancel", cause)
    );
  };
  const poll = async () => {
    if (!id || controller.signal.aborted) return;
    try {
      const status = await rpc.call(
        "providers.status",
        { id },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (status === "pending") {
        timer = setTimeout(() => void poll(), 750);
        return;
      }
      id = undefined;
      start?.release();
      store.update((s) => {
        s.phase = status;
        delete s.attempt;
      });
      if (status === "complete") changed();
      else {
        const reason = status === "expired"
          ? "The provider sign-in attempt expired."
          : "The provider reported that the sign-in attempt failed.";
        fail(
          "providers.status",
          new FailureCause(reason, {
            reason,
            recovery: "Start sign-in again.",
          }),
        );
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        const failed = id;
        id = undefined;
        if (failed) cancel(failed);
        start?.release();
        store.update((s) => {
          s.phase = "failed";
          delete s.attempt;
        });
        fail("providers.status", cause);
      }
    }
  };
  async function run(
    action: "providers.start" | "providers.complete",
    work: () => Promise<void>,
  ) {
    if (store.state.pending || controller.signal.aborted) return;
    store.update((s) => {
      s.pending = true;
    });
    try {
      await work();
    } catch (cause) {
      fail(action, cause);
    } finally {
      if (!controller.signal.aborted) {
        store.update((s) => {
          s.pending = false;
        });
      }
    }
  }
  return {
    state: store.state,
    connect(input: ProviderStart) {
      return run("providers.start", async () => {
        if (id) return;
        start?.release();
        start = rpc.start("providers.start", { ...input, ...target });
        const result = await start.result;
        if (controller.signal.aborted) {
          if (result) cancel(result.id);
          return;
        }
        if (result) {
          id = result.id;
          store.update((s) => {
            s.attempt = result.info;
            s.phase = "waiting";
          });
          void poll();
        } else {
          store.update((s) => {
            s.phase = "complete";
          });
          changed();
        }
      });
    },
    complete(code: string) {
      return run("providers.complete", async () => {
        if (id) await rpc.call("providers.complete", { id, code });
      });
    },
    dispose() {
      clearTimeout(timer);
      controller.abort();
      if (id) cancel(id);
      start?.release();
    },
  };
}

type AccountAction = { kind: "rename"; label: string } | {
  kind: "activate" | "remove";
};
export interface ProviderAccount {
  state: Readonly<{ pending: boolean }>;
  apply(action: AccountAction): Promise<boolean>;
}

function createProviderAccount(
  rpc: Rpc,
  target: ProviderLocation & ProviderDialogTarget & {
    integrationID: string;
    connectionID: string;
  },
  changed: () => void,
  factory: StateFactory,
  fail: ReportFailure,
): ProviderAccount {
  const store = factory({
    pending: false,
  });
  return {
    state: store.state,
    async apply(
      action: AccountAction,
    ) {
      if (store.state.pending) return false;
      store.update((s) => {
        s.pending = true;
      });
      try {
        await rpc.call(
          "providers.account",
          { ...target, ...action } satisfies
            & ProviderAccountAction
            & ProviderDialogTarget,
        );
        changed();
        return true;
      } catch (cause) {
        fail("providers.account", cause);
        return false;
      } finally {
        store.update((s) => {
          s.pending = false;
        });
      }
    },
  };
}

export interface ProviderControls {
  list(target: ProviderLocation): ProviderList;
  signIn(
    target: ProviderLocation & { integrationID: string },
    changed: () => void,
    label: string,
  ): ProviderSignIn;
  account(
    target: ProviderLocation & { integrationID: string; connectionID: string },
    changed: () => void,
    label: string,
  ): ProviderAccount;
}

export function createProviderControls(
  rpc: Rpc,
  factory: StateFactory = createState,
  scope: ProviderDialogTarget = {},
  context: {
    report?: OperationReportPort;
    target?: FailureTarget;
    unavailable?: string;
  } = {},
): ProviderControls {
  const { instance } = scope;
  const pinned = { ...scope };
  const report = (label?: string): ReportFailure => (action, cause) => {
    if (cause instanceof RequestReleased || isCancellation(cause)) return;
    context.report?.(operationFailure(cause, {
      facts: {
        action,
        actionLabel: rpc.metadata.get(action)?.pending,
        target: {
          ...context.target,
          label: label ?? context.target?.label,
        },
      },
    }));
  };
  return {
    list: (target) =>
      createProviderList(
        rpc,
        instance === undefined ? target : { ...target, instance },
        factory,
        report(),
        context.unavailable,
      ),
    signIn: (target, changed, label) =>
      createProviderSignIn(
        rpc,
        { ...target, ...pinned },
        changed,
        factory,
        report(label),
      ),
    account: (target, changed, label) =>
      createProviderAccount(
        rpc,
        { ...target, ...pinned },
        changed,
        factory,
        report(label),
      ),
  };
}
