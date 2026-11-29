// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ProviderAccountAction,
  ProviderAttemptInfo,
  ProviderDialogTarget,
  ProviderInstanceSelector,
  ProviderIntegration,
  ProviderLocation,
  ProviderStart,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import type { Operation } from "./requests.ts";
import type { Rpc } from "./rpc.ts";
import type { Feedback } from "./failures.ts";
import { actionFeedback, errorFeedback } from "./failure-features.ts";

interface ProviderList {
  state: Readonly<
    { rows: ProviderIntegration[]; loading: boolean; error?: Feedback }
  >;
  visible(): ProviderRow[];
  picker(): ProviderRow[];
  refresh(): Promise<void>;
  dispose(): void;
}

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
  factory: StateFactory = createState,
): ProviderList {
  const store = factory<
    { rows: ProviderIntegration[]; loading: boolean; error?: Feedback }
  >({
    rows: [],
    loading: true,
  });
  const controller = new AbortController();
  const watch = rpc.start(
    "providers.watch",
    target.instance === undefined ? {} : { instance: target.instance },
  );
  void watch.result.catch(() => {});
  let reading = false, dirty = false;
  const refresh = async () => {
    dirty = true;
    if (reading) return;
    reading = true;
    try {
      while (dirty && !controller.signal.aborted) {
        dirty = false;
        try {
          const rows = await rpc.call(
            "providers.list",
            target,
            controller.signal,
          );
          if (!controller.signal.aborted) {
            store.update((s) => {
              s.rows = rows;
              delete s.error;
              s.loading = false;
            });
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            store.update((s) => {
              s.error = actionFeedback(error);
              s.loading = false;
            });
          }
        }
      }
    } finally {
      reading = false;
    }
  };
  return {
    state: store.state,
    visible: () =>
      store.state.rows.map(providerRow).filter((row) =>
        row.connected || row.integration.mcpNeedsAuth
      ),
    picker: () => store.state.rows.map(providerRow),
    refresh,
    dispose() {
      controller.abort();
      watch.release();
    },
  };
}

interface AttemptView {
  pending: boolean;
  attempt?: ProviderAttemptInfo;
  phase: "idle" | "waiting" | "complete" | "failed" | "expired";
  error?: Feedback;
}
interface ProviderSignIn {
  state: Readonly<AttemptView>;
  connect(input: ProviderStart): Promise<void>;
  complete(code: string): Promise<void>;
  dispose(): void;
}

function createProviderSignIn(
  rpc: Rpc,
  target: ProviderLocation & ProviderDialogTarget & { integrationID: string },
  changed: () => void,
  factory: StateFactory = createState,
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
        s.error = errorFeedback(
          status === "expired"
            ? "Sign-in expired. Start again."
            : status === "failed"
            ? "Sign-in failed. Start again."
            : undefined,
        );
        delete s.attempt;
      });
      if (status === "complete") changed();
    } catch (error) {
      if (!controller.signal.aborted) {
        const failed = id;
        id = undefined;
        if (failed) {
          void rpc.call("providers.cancel", { id: failed }).catch(() => {});
        }
        store.update((s) => {
          s.phase = "failed";
          s.error = actionFeedback(error);
          delete s.attempt;
        });
      }
    }
  };
  async function run(work: () => Promise<void>) {
    if (store.state.pending || controller.signal.aborted) return;
    store.update((s) => {
      s.pending = true;
      delete s.error;
    });
    try {
      await work();
    } catch (error) {
      if (!controller.signal.aborted) {
        store.update((s) => {
          s.error = actionFeedback(error);
        });
      }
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
      return run(async () => {
        if (id) return;
        start?.release();
        start = rpc.start("providers.start", { ...input, ...target });
        const result = await start.result;
        if (controller.signal.aborted) {
          if (result) {
            void rpc.call("providers.cancel", { id: result.id }).catch(
              () => {},
            );
          }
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
      return run(async () => {
        if (id) await rpc.call("providers.complete", { id, code });
      });
    },
    dispose() {
      clearTimeout(timer);
      controller.abort();
      if (id) void rpc.call("providers.cancel", { id }).catch(() => {});
      start?.release();
    },
  };
}

type AccountAction = { kind: "rename"; label: string } | {
  kind: "activate" | "remove";
};
interface ProviderAccount {
  state: Readonly<{ pending: boolean; error?: Feedback }>;
  apply(action: AccountAction): Promise<boolean>;
}

function createProviderAccount(
  rpc: Rpc,
  target: ProviderLocation & ProviderDialogTarget & {
    integrationID: string;
    connectionID: string;
  },
  changed: () => void,
  factory: StateFactory = createState,
): ProviderAccount {
  const store = factory<{ pending: boolean; error?: Feedback }>({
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
        delete s.error;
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
      } catch (error) {
        store.update((s) => {
          s.error = actionFeedback(error);
        });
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
  ): ProviderSignIn;
  account(
    target: ProviderLocation & { integrationID: string; connectionID: string },
    changed: () => void,
  ): ProviderAccount;
}

export function createProviderControls(
  rpc: Rpc,
  factory: StateFactory,
  scope: ProviderDialogTarget = {},
): ProviderControls {
  const { instance } = scope;
  const pinned = { ...scope };
  return {
    list: (target) =>
      createProviderList(
        rpc,
        instance === undefined ? target : { ...target, instance },
        factory,
      ),
    signIn: (target, changed) =>
      createProviderSignIn(rpc, { ...target, ...pinned }, changed, factory),
    account: (target, changed) =>
      createProviderAccount(rpc, { ...target, ...pinned }, changed, factory),
  };
}
