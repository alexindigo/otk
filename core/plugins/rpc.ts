// SPDX-License-Identifier: LGPL-3.0-only
import type { PluginHook, PluginManifest, PluginSource } from "./manifest.ts";
import { dirname, fromFileUrl } from "@std/path";

export const workerEntryURL = new URL("./worker-entry.ts", import.meta.url);
export const workerEntryDir = dirname(fromFileUrl(workerEntryURL));
export type {
  PluginDataBatchOp,
  PluginDataBatchResult,
  PluginDataRecord,
  PluginDataScope,
} from "@otk/store";
import type {
  PluginDataBatchOp,
  PluginDataBatchResult,
  PluginDataRecord,
} from "@otk/store";

export type WorkerRequestKind = "render" | "panel" | "tool";
export type PluginRequestHandler = (
  input: unknown,
) => unknown | Promise<unknown>;
export interface PluginToolContext {
  sessionID?: string;
  taskID?: string;
  taskName?: string;
  directory: string;
  projectKey: string;
  instanceID: string;
}
export type PluginToolHandler = (
  args: unknown,
  context: PluginToolContext,
) => unknown | Promise<unknown>;
export interface PluginData {
  get(key: string): Promise<PluginDataRecord | null>;
  set(
    key: string,
    value: unknown,
    options?: { expectedRevision?: number },
  ): Promise<{ ok: true; revision: number } | { ok: false; code: "conflict" }>;
  delete(
    key: string,
    options?: { expectedRevision?: number },
  ): Promise<{ ok: true; deleted: boolean } | { ok: false; code: "conflict" }>;
  list(
    prefix?: string,
    limit?: number,
  ): Promise<Array<PluginDataRecord & { key: string }>>;
  batch(ops: PluginDataBatchOp[]): Promise<PluginDataBatchResult>;
}

export interface SessionRecord {
  value: unknown;
  revision: number;
}
export interface RunEndedEvent {
  sessionID: string;
  terminal: number;
  runID?: string;
  outcome: "succeeded" | "interrupted" | "failed";
  at: number;
}
export interface SettledEvent extends RunEndedEvent {
  outcome: "succeeded";
  occurrenceToken: string;
  controlOn: boolean;
  controlRevision: number;
  baselineTerminal: number;
}
export interface ControlChangedEvent {
  controlID: string;
  sessionID: string;
  on: boolean;
  controlRevision: number;
  baselineTerminal: number;
  at: number;
}
export interface PromptResolvedEvent {
  sessionID: string;
  terminal: number;
  occurrenceKey: string;
  state: "delivered" | "unknown" | "withdrawn" | "failed";
  at: number;
}
export interface ReconcileEvent {
  sessionID: string;
  controlOn: boolean;
  controlRevision: number;
  baselineTerminal: number;
  recentOccurrences: ReadonlyArray<
    Pick<RunEndedEvent, "terminal" | "outcome" | "at">
  >;
  pendingEffect?: {
    terminal: number;
    occurrenceKey: string;
    state: "admitted" | PromptResolvedEvent["state"];
    proposedAt: number;
    settledAt?: number;
  };
  at: number;
}
export interface PluginEvents {
  "session.runEnded": RunEndedEvent;
  "session.settled": SettledEvent;
  "control.changed": ControlChangedEvent;
  "prompt.resolved": PromptResolvedEvent;
  "session.reconcile": ReconcileEvent;
}
export interface StopDecision {
  sessionID: string;
  occurrenceToken: string;
  statePatch: unknown;
  expectedRevision: number;
  prompt?: { text: string };
}
export type DecisionResult =
  | { ok: true; revision: number; messageID?: string }
  | {
    ok: false;
    code:
      | "stale"
      | "conflict"
      | "unauthorized"
      | "selection-unknown"
      | "rejected";
    message: string;
  };
export interface PluginContext {
  readonly pluginId: string;
  readonly source: PluginSource;
  readonly renderers: {
    register(id: string, handler: PluginRequestHandler): () => void;
  };
  readonly panel: {
    handle(method: string, handler: PluginRequestHandler): () => void;
  };
  readonly tools: {
    register(name: string, handler: PluginToolHandler): () => void;
  };
  readonly data: {
    global: PluginData;
    project(projectKey: string): PluginData;
    task(taskID: string): PluginData;
  };
  readonly hooks: {
    on<K extends PluginHook>(
      name: K,
      handler: (event: PluginEvents[K]) => void | Promise<void>,
    ): () => void;
  };
  readonly controls: {
    setTooltipMeta(
      controlID: string,
      sessionID: string,
      meta: { lastPingAt?: number } | null,
    ): Promise<void>;
  };
  readonly sessionData: {
    get(sessionID: string): Promise<SessionRecord | null>;
    set(
      sessionID: string,
      value: unknown,
      options?: { expectedRevision?: number },
    ): Promise<
      { ok: true; revision: number } | { ok: false; code: "conflict" }
    >;
  };
  readonly actions: {
    commitStopDecision(input: StopDecision): Promise<DecisionResult>;
  };
  readonly diagnostics: { warn(message: string): Promise<void> };
  readonly timers: {
    setTimeout(fn: () => void | Promise<void>, ms: number): () => void;
    setInterval(fn: () => void | Promise<void>, ms: number): () => void;
  };
  register(disposer: () => void | Promise<void>): void;
}
export type WorkerOperation =
  | "data.get"
  | "data.set"
  | "data.delete"
  | "data.list"
  | "data.batch"
  | "controls.setTooltipMeta"
  | "sessionData.get"
  | "sessionData.set"
  | "actions.commitStopDecision"
  | "diagnostics.warn";
export type HostMessage =
  | {
    type: "init";
    manifest: PluginManifest;
    source: PluginSource;
    entry: string;
  }
  | { type: "ping"; id: number }
  | { type: "event"; id: number; hook: PluginHook; payload: unknown }
  | {
    type: "request";
    id: number;
    kind: WorkerRequestKind;
    name: string;
    input: unknown;
  }
  | { type: "reply"; id: number; ok: boolean; value?: unknown }
  | { type: "deactivate" };
export type WorkerMessage =
  | { type: "ready" }
  | { type: "pong"; id: number }
  | { type: "done"; id: number; ok: boolean }
  | { type: "response"; id: number; ok: true; value?: unknown }
  | { type: "response"; id: number; ok: false; error: string }
  | {
    type: "rpc";
    id: number;
    /** Set by the trusted bootstrap's async callback scope, not session args. */
    callbackID?: number;
    requestID?: number;
    operation: WorkerOperation;
    args: unknown[];
  }
  | { type: "deactivated" }
  | { type: "failure" };
const methods = new Set<string>([
  "data.get",
  "data.set",
  "data.delete",
  "data.list",
  "data.batch",
  "controls.setTooltipMeta",
  "sessionData.get",
  "sessionData.set",
  "actions.commitStopDecision",
  "diagnostics.warn",
]);
function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function validWorkerMessage(value: unknown): value is WorkerMessage {
  if (!object(value)) return false;
  switch (value.type) {
    case "ready":
    case "failure":
    case "deactivated":
      return true;
    case "pong":
      return Number.isSafeInteger(value.id);
    case "done":
      return Number.isSafeInteger(value.id) && typeof value.ok === "boolean";
    case "response":
      return Number.isSafeInteger(value.id) && (value.ok === true ||
        value.ok === false && typeof value.error === "string" &&
          value.error.length <= 1000);
    case "rpc":
      return Number.isSafeInteger(value.id) &&
        (value.callbackID === undefined ||
          Number.isSafeInteger(value.callbackID)) &&
        (value.requestID === undefined ||
          Number.isSafeInteger(value.requestID)) &&
        !(value.callbackID !== undefined && value.requestID !== undefined) &&
        methods.has(String(value.operation)) && Array.isArray(value.args);
    default:
      return false;
  }
}
/** Validate every call at the host boundary; Worker TypeScript is not authority. */
export function validateRpc(
  method: WorkerOperation,
  args: unknown[],
  manifest: PluginManifest,
): void {
  const [first, second, third] = args;
  if (method.startsWith("data.")) {
    validateDataRpc(method, args);
    return;
  } else if (method === "diagnostics.warn") {
    if (args.length === 1 && typeof first === "string") return;
  } else if (method === "sessionData.get") {
    if (args.length === 1 && identifier(first)) return;
  } else if (method === "sessionData.set") {
    if (
      args.length === 3 && identifier(first) && (third === undefined ||
        object(third) && (third.expectedRevision === undefined ||
            Number.isSafeInteger(third.expectedRevision) &&
              Number(third.expectedRevision) >= 0))
    ) {
      validateSessionValue(second);
      return;
    }
  } else if (method === "controls.setTooltipMeta") {
    if (
      args.length === 3 && manifest.ui.composerControls.some((item) =>
        item.id === first
      ) &&
      identifier(second) && (third === null || object(third) &&
          Object.keys(third).every((key) => key === "lastPingAt") &&
          (third.lastPingAt === undefined ||
            typeof third.lastPingAt === "number" &&
              Number.isFinite(third.lastPingAt)))
    ) return;
  } else if (
    method === "actions.commitStopDecision" && args.length === 1 &&
    object(first)
  ) {
    if (
      identifier(first.sessionID) && identifier(first.occurrenceToken) &&
      Number.isSafeInteger(first.expectedRevision) &&
      Number(first.expectedRevision) >= 0 &&
      (first.prompt === undefined || manifest.capabilities.sendPrompt &&
          object(first.prompt) && typeof first.prompt.text === "string")
    ) {
      validateSessionValue(first.statePatch);
      return;
    }
  }
  throw new TypeError("Invalid or unauthorized plugin RPC");
}
function validateDataRpc(method: WorkerOperation, args: unknown[]): void {
  const [scope, key, value, options] = args;
  if (
    !object(scope) ||
    !(scope.kind === "global" && Object.keys(scope).length === 1 ||
      scope.kind === "project" && Object.keys(scope).length === 2 &&
        typeof scope.projectKey === "string" && !!scope.projectKey.length &&
        scope.projectKey.length <= 512 && !scope.projectKey.includes("\0") &&
        scope.projectKey.isWellFormed() ||
      scope.kind === "task" && Object.keys(scope).length === 2 &&
        typeof scope.taskID === "string" && !!scope.taskID.length &&
        scope.taskID.length <= 512 && !scope.taskID.includes("\0") &&
        scope.taskID.isWellFormed())
  ) throw new TypeError("Invalid plugin data scope");
  if (method === "data.batch") {
    if (
      args.length === 2 && Array.isArray(key) &&
      key.every((op) =>
        object(op) && typeof op.key === "string" && op.key.isWellFormed()
      )
    ) return;
  } else if (method === "data.list") {
    if (
      args.length === 3 &&
      (key === undefined || typeof key === "string" && key.isWellFormed()) &&
      (value === undefined ||
        Number.isSafeInteger(value) && Number(value) >= 1 &&
          Number(value) <= 500)
    ) return;
  } else if (
    typeof key === "string" && key.length > 0 && key.length <= 200 &&
    !key.includes("\0") && key.isWellFormed()
  ) {
    if (method === "data.get" && args.length === 2) return;
    const revisionOptions = method === "data.set" ? options : value;
    if (
      (method === "data.set" && args.length === 4 ||
        method === "data.delete" && args.length === 3) &&
      (revisionOptions === undefined || object(revisionOptions) &&
          Object.keys(revisionOptions).every((key) =>
            key === "expectedRevision"
          ) &&
          (revisionOptions.expectedRevision === undefined ||
            Number.isSafeInteger(revisionOptions.expectedRevision) &&
              Number(revisionOptions.expectedRevision) >= 0))
    ) {
      if (method === "data.set") {
        const json = JSON.stringify(value);
        if (
          json === undefined ||
          new TextEncoder().encode(json).length > 64 * 1024
        ) throw new TypeError("Invalid plugin data value");
      }
      return;
    }
  }
  throw new TypeError("Invalid plugin data RPC");
}
export function validateSessionValue(value: unknown): void {
  const text = JSON.stringify(value);
  if (text === undefined || new TextEncoder().encode(text).length > 16 * 1024) {
    throw new TypeError("Plugin session value must be JSON within 16 KiB");
  }
}
/** No permissions are inherited, including Deno's module-import permission. */
export function workerPermissions(read: string[]): Deno.PermissionOptions {
  return {
    net: false,
    env: false,
    run: false,
    ffi: false,
    sys: false,
    write: false,
    import: false,
    read,
  };
}
/** Explicit type for the flag-gated API, also checked by flag-free `deno check`. */
export interface SandboxedWorkerOptions extends WorkerOptions {
  deno: { permissions: Deno.PermissionOptions };
}
