// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ExternalProviderSource,
  type ExternalToolRow,
  FailureCause,
  type FailureTarget,
  isCancellation,
  type ProviderAccountAction,
  type ProviderAccountIdentity,
  type ProviderAttemptInfo,
  type ProviderConnection,
  type ProviderDialogTarget,
  type ProviderInstanceSelector,
  type ProviderIntegration,
  type ProviderLocation,
  type ProviderMethod,
  type ProviderQuotaSnapshot,
  type ProviderStart,
  type ProviderStartResult,
  type RpcMethod,
  type SignInGuidedState,
  type SignInTerminal,
  type ToolSignIn,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import type { Operation } from "./requests.ts";
import type { Rpc } from "./rpc.ts";
import { RequestFailure, RequestReleased } from "./failures.ts";
import {
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";

export {
  createOwnerDetails,
  ownerAuthLabel,
  type OwnerDetails,
  type OwnerDetailsView,
  type OwnerProviderInventory,
  type OwnerProviderView,
  type OwnerQuotaWindowView,
  projectOwnerDetails,
  quotaResetLabel,
} from "./owner-details.ts";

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
  refresh(quiet?: boolean): Promise<void>;
  dispose(): void;
}

type ReportFailure = (action: RpcMethod, cause: unknown) => void;

export interface ProviderRow {
  integration: ProviderIntegration;
  active?: ProviderIntegration["connections"][number];
  otherAccounts: ProviderIntegration["connections"];
  connected: boolean;
  connectionLabel: string;
}

export function formatProviderAccount(
  account?: ProviderAccountIdentity,
): string | undefined {
  if (!account) return;
  const { email, plan, org } = account;
  return email && plan ? `${email} (${plan})` : email ?? org;
}

export function providerAccountParts(
  label: string,
  integrationName: string,
  account?: ProviderAccountIdentity,
): { primary: string; secondary?: string; title: string } {
  const identity = formatProviderAccount(account);
  if (!identity) return { primary: label, title: label };
  if (!label || label === integrationName) {
    return {
      primary: identity,
      title: account?.org ? `${identity} (${account.org})` : identity,
    };
  }
  return {
    primary: label,
    secondary: identity,
    title: `${label} - ${identity}`,
  };
}

/** The sign-in result cannot use identity from the dialog's opening inventory. */
export function newlyConnectedProviderAccount(
  before: readonly ProviderConnection[],
  active: ProviderConnection | undefined,
): ProviderAccountIdentity | undefined {
  if (active?.kind !== "credential" || active.needsAuth || !active.account) {
    return;
  }
  const prior = before.find((row) =>
    row.kind === "credential" && row.id === active.id
  );
  if (prior?.kind !== "credential" || prior.needsAuth) return active.account;
  const { email, plan, org } = active.account;
  if (
    email !== prior.account?.email || plan !== prior.account?.plan ||
    org !== prior.account?.org
  ) return active.account;
}

export function projectProgramAccounts(
  list: ProviderListState,
  tools: ProviderTools["state"],
): {
  tag: "loading" | "ready" | "failed" | "unavailable";
  items: Array<{ key: string; name: string; account: string }>;
} {
  if (list.tag === "unsupported") return { tag: "unavailable", items: [] };
  if (list.tag === "failed") return { tag: "failed", items: [] };
  if (list.tag !== "ready") return { tag: "loading", items: [] };

  const items = list.value.visible.flatMap(({ integration, active }) =>
    active && !active.needsAuth
      ? [{
        key: `provider:${integration.id}`,
        name: integration.name,
        account: formatProviderAccount(
          active.kind === "credential" ? active.account : undefined,
        ) ?? active.label,
      }]
      : []
  );
  for (const tool of tools.rows) {
    if (tool.source.state !== "signed-in") continue;
    items.push({
      key: `tool:${tool.id}`,
      name: tool.name,
      account: formatProviderAccount(tool.source.account) ?? "Signed in",
    });
  }
  return { tag: "ready", items };
}

function providerRow(integration: ProviderIntegration): ProviderRow {
  // V2 orders the selected credential first, followed by the other accounts.
  const [active, ...otherAccounts] = integration.connections;
  const connected = integration.connections.some((account) =>
    !account.needsAuth
  );
  const source = active?.kind === "credential" && active.method === "external"
    ? integration.methods.find((method) => method.kind === "external")?.source
    : undefined;
  return {
    integration,
    active,
    otherAccounts,
    connected,
    connectionLabel:
      source?.state === "checking" || source?.state === "unavailable"
        ? externalStatusLabel(source)
        : integration.mcpNeedsAuth || active?.needsAuth
        ? "Sign-in needed"
        : connected
        ? "Connected"
        : "Not connected",
  };
}

export function visibleProvider(row: ProviderRow): boolean {
  return row.connected || row.integration.mcpNeedsAuth === true ||
    row.integration.connections.some((account) =>
      account.kind === "credential" && account.method === "external"
    ) ||
    row.integration.methods.some((method) =>
      method.kind === "external" &&
      row.integration.connections.some((account) =>
        account.kind === "credential" && account.method === method.id
      )
    );
}

export interface ExternalProviderView {
  description: string;
  reason?: string;
  label: string;
  complete: boolean;
  action?: "Sign in" | "Connect" | "Retry";
  signIn: boolean;
  source?: ExternalProviderSource;
}

export function externalStatusLabel(source?: ExternalProviderSource): string {
  const previous = source?.lastGood === "signed-in"
    ? "Signed in"
    : source?.lastGood === "signed-out"
    ? "Sign-in needed"
    : undefined;
  switch (source?.state) {
    case "signed-in":
      return "Signed in";
    case "signed-out":
    case "sign-in-needed":
      return "Sign-in needed";
    case "checking":
      return previous
        ? `Checking... (last: ${previous})`
        : "Checking sign-in...";
    default:
      return previous
        ? `Status unavailable (last: ${previous})`
        : "Sign-in status unavailable";
  }
}

export function externalToolAction(
  source: ExternalProviderSource,
): "Sign in" | "Retry" | undefined {
  if (source.state === "signed-out" && source.signIn) return "Sign in";
  if (source.state === "unavailable") return "Retry";
}

export function externalToolMenuActions(
  source?: ExternalProviderSource,
): { signOut: boolean; switchAccount: boolean } {
  const signOut = source?.state === "signed-in" && source.signOut === true;
  return { signOut, switchAccount: signOut && source.signIn === true };
}

export function externalProviderView(
  method: Extract<ProviderMethod, { kind: "external" }>,
  integration: ProviderIntegration,
  terminal?: SignInTerminal,
): ExternalProviderView {
  const source = method.source;
  const saved = integration.connections.some((row) =>
    row.kind === "credential" &&
    (row.method === "external" || row.method === method.id)
  );
  const signedIn = source?.state === "signed-in";
  const signIn = source?.signIn === true &&
    (source.state === "sign-in-needed" || source.state === "signed-out");
  return {
    description: source?.description ?? `Uses ${method.label} outside OTK`,
    reason: source?.reason,
    label: externalStatusLabel(source),
    complete: signedIn && saved,
    action: terminal
      ? undefined
      : signIn
      ? "Sign in"
      : source?.state === "unavailable" && source.toolID
      ? "Retry"
      : saved || source?.state === "checking" || source?.state === "unavailable"
      ? undefined
      : "Connect",
    signIn,
    source,
  };
}

export interface ProviderWatchSubscription {
  ensure(): Promise<boolean>;
  isSettled(): boolean;
  dispose(): void;
}

/** Own a re-subscribable providers.watch lease that settles registration before initial reads. */
export function createProviderWatchSubscription(
  startWatch: () => { result: Promise<unknown>; release(): void },
  signal: AbortSignal,
  onFailure: (cause: unknown) => void,
): ProviderWatchSubscription {
  let active: { result: Promise<unknown>; release(): void } | undefined;
  let ready: Promise<boolean> | undefined;
  let failed = false;
  let settled = false;
  function ensure(): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!active || failed) {
      active?.release();
      failed = false;
      settled = false;
      const lease = active = startWatch();
      ready = lease.result.then(
        () => {
          if (active === lease) settled = true;
          return true;
        },
        (cause) => {
          if (active === lease) {
            failed = true;
            settled = false;
            active = undefined;
            ready = undefined;
          }
          if (!signal.aborted) onFailure(cause);
          return false;
        },
      );
    }
    return ready!;
  }
  return {
    ensure,
    isSettled: () => settled && !failed && active !== undefined,
    dispose() {
      active?.release();
      active = undefined;
      ready = undefined;
      settled = false;
    },
  };
}

function createProviderList(
  rpc: Rpc,
  target: ProviderLocation & ProviderInstanceSelector,
  factory: StateFactory,
  fail: ReportFailure,
  unavailable?: string,
  onWatchReady?: (ensure: (() => Promise<boolean>) | undefined) => void,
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
  const watch = unavailable ? undefined : createProviderWatchSubscription(
    () =>
      rpc.start(
        "providers.watch",
        target.instance === undefined ? {} : { instance: target.instance },
      ),
    controller.signal,
    (cause) => fail("providers.watch", cause),
  );
  if (watch) {
    onWatchReady?.(() => watch.ensure());
    void watch.ensure();
  }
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
  let announce = false;
  async function readPending() {
    while (dirty && !controller.signal.aborted) {
      dirty = false;
      const notify = announce;
      announce = false;
      const lastGood = snapshot();
      const before = store.state.current;
      if (notify && before.tag !== "first-loading") {
        publish({ tag: "refreshing", lastGood });
      }
      if (watch && !watch.isSettled()) {
        await watch.ensure();
        if (controller.signal.aborted) return;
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
      const visible = choices.filter(visibleProvider);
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
    refresh(quiet = false) {
      if (unavailable || controller.signal.aborted) return Promise.resolve();
      dirty = true;
      announce ||= !quiet;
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
      watch?.dispose();
      onWatchReady?.(undefined);
    },
  };
}

interface AttemptView {
  pending: boolean;
  attempt?: ProviderAttemptInfo;
  terminal?: SignInTerminal;
  guided?: SignInGuidedState;
  guidedCapable?: true;
  phase: "idle" | "waiting" | "complete" | "failed" | "expired";
}

function sameGuidedState(
  a: SignInGuidedState | undefined,
  b: SignInGuidedState | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  switch (a.kind) {
    case "starting":
      return true;
    case "ready":
      return b.kind === "ready" && a.url === b.url &&
        a.inputKind === b.inputKind && a.error === b.error;
    case "submitting":
      return b.kind === "submitting" && a.url === b.url &&
        a.inputKind === b.inputKind;
    case "interactive":
      return b.kind === "interactive" && a.reason === b.reason;
  }
}
export interface ProviderSignIn {
  state: Readonly<AttemptView>;
  connect(input: ProviderStart | ToolSignIn): Promise<void>;
  complete(code: string): Promise<void>;
  externalView(
    method: ProviderMethod,
  ): ReturnType<typeof externalProviderView> | undefined;
  dispose(): void;
}

/** Retry transient OAuth/command status polling errors until terminal state or expiry. */
export function statusPollRetryDelay(
  cause: unknown,
  attempt: ProviderAttemptInfo | undefined,
  now: number = Date.now(),
): number | undefined {
  if (
    cause instanceof RequestFailure &&
    cause.failure.code === "providers.attempt"
  ) {
    return undefined;
  }
  const expires = attempt && attempt.kind !== "terminal"
    ? attempt.expires
    : undefined;
  if (expires !== undefined && now >= expires) {
    return undefined;
  }
  return 1_500;
}

function createProviderSignIn(
  rpc: Rpc,
  target: ProviderLocation & ProviderDialogTarget & { integrationID?: string },
  changed: () => void,
  factory: StateFactory,
  fail: ReportFailure,
  external?: { list: ProviderList; integration: ProviderIntegration },
): ProviderSignIn {
  const store = factory<AttemptView>({
    pending: false,
    phase: "idle",
  });
  const controller = new AbortController();
  let start:
    | Operation<ProviderStartResult>
    | undefined;
  let id: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function externalIntegration(): ProviderIntegration | undefined {
    return external?.list.snapshot()?.choices.find((row) =>
      row.integration.id === target.integrationID
    )?.integration ?? external?.integration;
  }
  function currentExternalView(method: ProviderMethod) {
    if (method.kind !== "external") return;
    const integration = externalIntegration();
    if (!integration) return;
    const live = integration.methods.find((item) =>
      item.kind === "external" && item.id === method.id
    );
    const activeTerminal = store.state.phase === "waiting"
      ? store.state.terminal
      : undefined;
    const view = externalProviderView(
      live?.kind === "external" ? live : method,
      integration,
      activeTerminal,
    );
    return store.state.phase === "complete"
      ? { ...view, complete: true }
      : activeTerminal
      ? { ...view, complete: false }
      : view;
  }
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
        if (store.state.guidedCapable) {
          try {
            const nextGuided = await rpc.call(
              "providers.guided",
              { id },
              controller.signal,
            );
            if (controller.signal.aborted) return;
            if (
              nextGuided &&
              !sameGuidedState(store.state.guided, nextGuided)
            ) {
              store.update((s) => {
                s.guided = nextGuided;
              });
            }
          } catch {
            /* Gracefully ignore transient errors while polling guided state. */
          }
        }
        if (controller.signal.aborted) return;
        const delay = store.state.guided?.kind === "starting" ? 400 : 750;
        timer = setTimeout(() => void poll(), delay);
        return;
      }
      id = undefined;
      start?.release();
      store.update((s) => {
        s.phase = status;
        delete s.attempt;
        if (status === "failed" && s.guidedCapable) {
          s.guided = { kind: "interactive" };
        } else {
          delete s.guided;
        }
      });
      if (status === "complete") changed();
      else {
        if (store.state.terminal) changed();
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
      if (controller.signal.aborted) return;
      const delay = statusPollRetryDelay(cause, store.state.attempt);
      if (delay !== undefined) {
        timer = setTimeout(() => void poll(), delay);
        return;
      }
      id = undefined;
      start?.release();
      const terminal = cause instanceof RequestFailure &&
        cause.failure.code === "providers.attempt";
      store.update((s) => {
        s.phase = terminal ? "failed" : "expired";
        delete s.attempt;
        if (terminal && s.guidedCapable) {
          s.guided = { kind: "interactive" };
        } else {
          delete s.guided;
        }
      });
      if (terminal) {
        if (store.state.terminal) changed();
        fail("providers.status", cause);
      } else {
        const reason = "The provider sign-in attempt expired.";
        fail(
          "providers.status",
          new FailureCause(reason, {
            reason,
            recovery: "Start sign-in again.",
          }),
        );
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
    externalView: currentExternalView,
    connect(input: ProviderStart | ToolSignIn) {
      return run("providers.start", async () => {
        if (id) return;
        start?.release();
        store.update((s) => {
          delete s.terminal;
          delete s.attempt;
          delete s.guided;
          delete s.guidedCapable;
          s.phase = "idle";
        });
        start = input.kind === "tool"
          ? rpc.start("providers.start", {
            kind: "tool",
            toolID: input.toolID,
            instance: target.instance,
            generation: target.generation,
            principal: target.principal,
          })
          : rpc.start("providers.start", {
            ...input,
            ...target,
            integrationID: target.integrationID ?? input.integrationID,
          });
        const result = await start.result;
        if (controller.signal.aborted) {
          if (result) cancel(result.id);
          return;
        }
        if (result?.info.kind === "terminal") {
          id = result.id;
          const terminal = result.info.terminal;
          const guided = result.info.guided;
          store.update((s) => {
            s.terminal = terminal;
            s.phase = "waiting";
            if (guided) {
              s.guidedCapable = true;
              s.guided = { kind: "starting" };
            }
          });
          void poll();
        } else if (result) {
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
          start.release();
          changed();
        }
      });
    },
    complete(code: string) {
      return run("providers.complete", async () => {
        if (!id) return;
        await rpc.call("providers.complete", { id, code });
        if (controller.signal.aborted) return;
        if (store.state.guided?.kind === "ready") {
          const { url, inputKind } = store.state.guided;
          store.update((s) => {
            s.guided = { kind: "submitting", url, inputKind };
          });
        }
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
  usage(
    refresh?: boolean,
    signal?: AbortSignal,
  ): Promise<ProviderQuotaSnapshot>;
  list(target: ProviderLocation): ProviderList;
  tools(): ProviderTools;
  refreshTool(id: string): Promise<void>;
  toolSignOutPending(toolID: string): boolean;
  signOutTool(
    toolID: string,
    label: string,
    changed: () => Promise<void> | void,
  ): Promise<boolean>;
  signIn(
    target: ProviderLocation & { integrationID?: string },
    changed: () => void,
    label: string,
    external?: { list: ProviderList; integration: ProviderIntegration },
  ): ProviderSignIn;
  account(
    target: ProviderLocation & { integrationID: string; connectionID: string },
    changed: () => void,
    label: string,
  ): ProviderAccount;
}

export interface ProviderTools {
  readonly state: Readonly<{ rows: ExternalToolRow[] }>;
  refresh(): Promise<void>;
  dispose(): void;
}

function createProviderTools(
  rpc: Rpc,
  factory: StateFactory,
  target: ProviderInstanceSelector,
  supported: boolean,
  waitForWatch?: () => Promise<boolean> | undefined,
): ProviderTools {
  const controller = new AbortController();
  const store = factory({ rows: [] as ExternalToolRow[] });
  let serial = 0;
  let pending: Promise<void> | undefined;
  async function readTools(request: number): Promise<void> {
    if (waitForWatch) await waitForWatch();
    if (controller.signal.aborted) return;
    if (request !== serial) return pending;
    try {
      const rows = await rpc.call("providers.tools", target, controller.signal);
      if (controller.signal.aborted) return;
      if (request === serial) store.update((state) => state.rows = rows);
    } catch {
      /* A tools refresh never reports transient RPC loss as a toast. */
    }
    // Sign-out waits for the visible inventory, including a concurrent watch refresh.
    if (request !== serial) await pending;
  }
  return {
    state: store.state,
    refresh() {
      if (!supported || controller.signal.aborted) return Promise.resolve();
      return pending = readTools(++serial);
    },
    dispose() {
      controller.abort();
    },
  };
}

export function createProviderControls(
  rpc: Rpc,
  factory: StateFactory = createState,
  scope: ProviderDialogTarget = {},
  context: {
    report?: OperationReportPort;
    target?: FailureTarget;
    unavailable?: string;
    externalTools?: boolean;
  } = {},
): ProviderControls {
  const { instance } = scope;
  const pinned = { ...scope };
  const toolScope = instance === undefined ? {} : { instance };
  async function refreshTool(toolID: string): Promise<void> {
    if (!context.externalTools) return;
    try {
      await rpc.call("providers.tool.refresh", { ...toolScope, toolID });
    } catch { /* Keep last-good status through transient transport loss. */ }
  }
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
  const toolActions = factory({ signingOut: [] as string[] });
  const toolSignOutPending = (toolID: string) =>
    toolActions.state.signingOut.includes(toolID);
  let activeWatchReady: (() => Promise<boolean>) | undefined;
  return {
    usage: (refresh = false, signal) =>
      rpc.call("providers.usage", { ...toolScope, refresh }, signal),
    tools: () =>
      createProviderTools(
        rpc,
        factory,
        toolScope,
        context.externalTools === true && !context.unavailable,
        () => activeWatchReady?.(),
      ),
    refreshTool,
    toolSignOutPending,
    async signOutTool(toolID, label, changed) {
      if (toolSignOutPending(toolID)) return false;
      toolActions.update((state) => {
        state.signingOut = [...state.signingOut, toolID];
      });
      try {
        await rpc.call("providers.tool.signOut", { ...pinned, toolID });
        await changed();
        return true;
      } catch (cause) {
        report(label)("providers.tool.signOut", cause);
        return false;
      } finally {
        toolActions.update((state) => {
          state.signingOut = state.signingOut.filter((id) => id !== toolID);
        });
      }
    },
    list: (target) =>
      createProviderList(
        rpc,
        instance === undefined ? target : { ...target, instance },
        factory,
        report(),
        context.unavailable,
        (ensure) => {
          activeWatchReady = ensure;
        },
      ),
    signIn: (target, changed, label, external) =>
      createProviderSignIn(
        rpc,
        { ...target, ...pinned },
        changed,
        factory,
        report(label),
        external,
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
