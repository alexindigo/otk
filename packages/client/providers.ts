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
  type ProviderStart,
  type ProviderStartResult,
  type RpcMethod,
  type SignInTerminal,
  type ToolSignIn,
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
  account?: ProviderAccountIdentity;
  label: string;
  complete: boolean;
  action?: "Sign in" | "Connect" | "Retry";
  signIn: boolean;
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
    ...(source?.account ? { account: source.account } : {}),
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
      watch?.release();
    },
  };
}

interface AttemptView {
  pending: boolean;
  attempt?: ProviderAttemptInfo;
  terminal?: SignInTerminal;
  externalConnected?: true;
  phase: "idle" | "waiting" | "complete" | "failed" | "expired";
}
export interface ProviderSignIn {
  state: Readonly<AttemptView>;
  connect(input: ProviderStart | ToolSignIn): Promise<void>;
  complete(code: string): Promise<void>;
  external(methodID?: string): void;
  externalView(
    method: ProviderMethod,
  ): ReturnType<typeof externalProviderView> | undefined;
  dispose(): void;
}

function createProviderSignIn(
  rpc: Rpc,
  target: ProviderLocation & ProviderDialogTarget & { integrationID?: string },
  changed: () => void,
  factory: StateFactory,
  fail: ReportFailure,
  external?: { list: ProviderList; integration: ProviderIntegration },
  refreshTool?: (toolID: string) => Promise<void>,
): ProviderSignIn {
  const store = factory<AttemptView>({
    pending: false,
    phase: "idle",
  });
  const controller = new AbortController();
  let start:
    | Operation<ProviderStartResult>
    | undefined;
  let finish: Operation<ProviderStartResult> | undefined;
  let terminalInput: Extract<ProviderStart, { kind: "external" }> | undefined;
  let id: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let externalTimer: ReturnType<typeof setTimeout> | undefined;
  let externalMethod: string | undefined;
  let externalGeneration = 0;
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
    const view = externalProviderView(
      live?.kind === "external" ? live : method,
      integration,
      store.state.terminal,
    );
    return store.state.terminal && !store.state.externalConnected
      ? { ...view, complete: false }
      : view;
  }
  function externalSignedIn(methodID: string): boolean {
    return externalIntegration()?.methods.some((method) =>
      method.kind === "external" && method.id === methodID &&
      method.source?.state === "signed-in"
    ) === true;
  }
  async function finishExternalSignIn(methodID: string) {
    const input = terminalInput;
    if (
      input?.methodID !== methodID || !target.integrationID || finish ||
      store.state.externalConnected
    ) {
      return;
    }
    await run("providers.start", async () => {
      const request = rpc.start("providers.start", {
        ...target,
        integrationID: target.integrationID!,
        kind: "external",
        methodID: input.methodID,
        answer: input.answer,
      });
      finish = request;
      try {
        await request.result;
        if (controller.signal.aborted) return;
        store.update((state) => {
          state.externalConnected = true;
        });
        changed();
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (id) cancel(id);
        id = undefined;
        terminalInput = undefined;
        store.update((state) => {
          delete state.terminal;
        });
        throw cause;
      } finally {
        request.release();
        finish = undefined;
      }
    });
  }
  function watchExternal(methodID?: string): void {
    if (methodID === externalMethod) return;
    externalMethod = methodID;
    const generation = ++externalGeneration;
    clearTimeout(externalTimer);
    if (!methodID || !external) return;
    async function checkExternal() {
      if (
        controller.signal.aborted || generation !== externalGeneration ||
        !methodID
      ) return;
      if (!externalSignedIn(methodID)) {
        const method = externalIntegration()?.methods.find((value) =>
          value.kind === "external" && value.id === methodID
        );
        if (
          terminalInput && method?.kind === "external" && method.source?.toolID
        ) {
          await refreshTool?.(method.source.toolID);
        }
        await external!.list.refresh(true);
      }
      if (generation !== externalGeneration || controller.signal.aborted) {
        return;
      }
      if (externalSignedIn(methodID) && !store.state.pending) {
        await finishExternalSignIn(methodID);
        return;
      }
      externalTimer = setTimeout(checkExternal, 1_500);
    }
    externalTimer = setTimeout(checkExternal, 1_500);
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
    external: watchExternal,
    externalView: currentExternalView,
    connect(input: ProviderStart | ToolSignIn) {
      return run("providers.start", async () => {
        if (id || store.state.terminal) return;
        start?.release();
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
          if (input.kind === "external") terminalInput = input;
          const terminal = result.info.terminal;
          store.update((s) => {
            s.terminal = terminal;
          });
          changed();
        } else if (result) {
          id = result.id;
          store.update((s) => {
            s.attempt = result.info;
            s.phase = "waiting";
          });
          void poll();
        } else {
          if (input.kind !== "external") {
            store.update((s) => {
              s.phase = "complete";
            });
          } else start.release();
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
      clearTimeout(externalTimer);
      controller.abort();
      if (id) cancel(id);
      start?.release();
      finish?.release();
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
  tools(): ProviderTools;
  refreshTool(id: string): Promise<void>;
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
): ProviderTools {
  const controller = new AbortController();
  const store = factory({ rows: [] as ExternalToolRow[] });
  let serial = 0;
  return {
    state: store.state,
    async refresh() {
      if (!supported || controller.signal.aborted) return;
      const request = ++serial;
      try {
        const rows = await rpc.call(
          "providers.tools",
          target,
          controller.signal,
        );
        if (request === serial && !controller.signal.aborted) {
          store.update((state) => state.rows = rows);
        }
      } catch {
        /* A tools refresh never reports transient RPC loss as a toast. */
      }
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
  return {
    tools: () =>
      createProviderTools(
        rpc,
        factory,
        toolScope,
        context.externalTools === true && !context.unavailable,
      ),
    refreshTool,
    list: (target) =>
      createProviderList(
        rpc,
        instance === undefined ? target : { ...target, instance },
        factory,
        report(),
        context.unavailable,
      ),
    signIn: (target, changed, label, external) =>
      createProviderSignIn(
        rpc,
        { ...target, ...pinned },
        changed,
        factory,
        report(label),
        external,
        refreshTool,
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
