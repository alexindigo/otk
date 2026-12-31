// SPDX-License-Identifier: LGPL-3.0-only
// Trusted, deliberately tiny bootstrap: no application, store or npm dependencies.
import { AsyncLocalStorage } from "node:async_hooks";
import type { PluginHook } from "./manifest.ts";
import {
  type HostMessage,
  isImportReadDenial,
  type PluginContext,
  type PluginEvents,
  type WorkerMessage,
  type WorkerOperation,
} from "./rpc.ts";

const port = globalThis as unknown as {
  postMessage(message: WorkerMessage): void;
  onmessage: ((event: MessageEvent<HostMessage>) => void) | null;
};
const handlers = new Map<
  PluginHook,
  ((event: unknown) => void | Promise<void>)[]
>();
const replies = new Map<
  number,
  { resolve(value: unknown): void; reject(error: Error): void }
>();
const disposers: (() => void | Promise<void>)[] = [];
const timers = new Set<ReturnType<typeof setTimeout>>();
const callback = new AsyncLocalStorage<number>();
let sequence = 0, active = false, initialized = false;

function send(message: WorkerMessage): void {
  port.postMessage(message);
}
function call<T>(operation: WorkerOperation, args: unknown[]): Promise<T> {
  if (!active) return Promise.reject(new Error("Plugin is inactive"));
  const id = ++sequence;
  return new Promise<T>((resolve, reject) => {
    replies.set(id, { resolve: (value) => resolve(value as T), reject });
    send({ type: "rpc", id, callbackID: callback.getStore(), operation, args });
  });
}
function managedTimer(
  fn: () => void | Promise<void>,
  ms: number,
  repeat: boolean,
): () => void {
  if (!active) throw new Error("Plugin is inactive");
  const run = () => {
    if (!repeat) timers.delete(timer);
    if (active) Promise.resolve().then(fn).catch(failure);
  };
  const timer = repeat ? setInterval(run, ms) : setTimeout(run, ms);
  timers.add(timer);
  return function cancelTimer(): void {
    timers.delete(timer);
    clearTimeout(timer);
    clearInterval(timer);
  };
}
function failure(): void {
  send({ type: "failure" });
}
function context(
  message: Extract<HostMessage, { type: "init" }>,
): PluginContext {
  return Object.freeze({
    pluginId: message.manifest.id,
    source: message.source,
    hooks: Object.freeze({
      on<K extends PluginHook>(
        name: K,
        handler: (event: PluginEvents[K]) => void | Promise<void>,
      ): () => void {
        if (
          !active || !message.manifest.hooks.includes(name) ||
          typeof handler !== "function"
        ) {
          throw new TypeError("Undeclared plugin hook");
        }
        function registered(event: unknown): void | Promise<void> {
          return handler(event as PluginEvents[K]);
        }
        handlers.set(name, [...(handlers.get(name) ?? []), registered]);
        return function unsubscribeHook(): void {
          const remaining = (handlers.get(name) ?? []).filter((item) =>
            item !== registered
          );
          if (remaining.length) handlers.set(name, remaining);
          else handlers.delete(name);
        };
      },
    }),
    controls: Object.freeze({
      setTooltipMeta: (
        controlID: string,
        sessionID: string,
        meta: { lastPingAt?: number } | null,
      ) => call<void>("controls.setTooltipMeta", [controlID, sessionID, meta]),
    }),
    sessionData: Object.freeze({
      get: (sessionID: string) =>
        call<Awaited<ReturnType<PluginContext["sessionData"]["get"]>>>(
          "sessionData.get",
          [sessionID],
        ),
      set: (
        sessionID: string,
        value: unknown,
        options?: { expectedRevision?: number },
      ) =>
        call<Awaited<ReturnType<PluginContext["sessionData"]["set"]>>>(
          "sessionData.set",
          [sessionID, value, options],
        ),
    }),
    actions: Object.freeze({
      commitStopDecision: (
        input: Parameters<PluginContext["actions"]["commitStopDecision"]>[0],
      ) =>
        call<
          Awaited<ReturnType<PluginContext["actions"]["commitStopDecision"]>>
        >("actions.commitStopDecision", [input]),
    }),
    diagnostics: Object.freeze({
      warn: (message: string) => call<void>("diagnostics.warn", [message]),
    }),
    timers: Object.freeze({
      setTimeout: (fn: () => void | Promise<void>, ms: number) =>
        managedTimer(fn, ms, false),
      setInterval: (fn: () => void | Promise<void>, ms: number) =>
        managedTimer(fn, ms, true),
    }),
    register(disposer: () => void | Promise<void>): void {
      if (!active || typeof disposer !== "function") {
        throw new TypeError("Invalid disposer");
      }
      disposers.push(disposer);
    },
  });
}
async function initialize(
  message: Extract<HostMessage, { type: "init" }>,
): Promise<void> {
  if (initialized) throw new Error("Already initialized");
  initialized = true;
  active = true;
  const url = new URL(message.entry);
  if (url.protocol !== "file:") {
    throw new TypeError("Plugin entry must be a file URL");
  }
  const module = await import(url.href);
  if (typeof module.activate !== "function") {
    throw new TypeError("Missing activate");
  }
  await module.activate(context(message));
  if (active) send({ type: "ready" });
}
async function probe(
  message: Extract<HostMessage, { type: "probe" }>,
): Promise<void> {
  let positive = false, denied = false;
  try {
    positive = (await import(message.allowed)).marker === "ok";
  } catch { /* fail closed */ }
  try {
    await import(message.outside);
  } catch (error) {
    denied = isImportReadDenial(error, message.outsidePath);
  }
  send({ type: "probe-result", positive, denied });
}
async function deactivate(): Promise<void> {
  active = false;
  for (const timer of timers) {
    clearTimeout(timer);
    clearInterval(timer);
  }
  timers.clear();
  for (const reply of replies.values()) {
    reply.reject(new Error("Plugin deactivated"));
  }
  replies.clear();
  for (const dispose of disposers.splice(0).reverse()) {
    try {
      await dispose();
    } catch { /* host deadline still joins teardown */ }
  }
  handlers.clear();
  send({ type: "deactivated" });
}
async function dispatch(
  message: Extract<HostMessage, { type: "event" }>,
): Promise<void> {
  if (!active) return;
  try {
    for (const handler of handlers.get(message.hook) ?? []) {
      await callback.run(message.id, () => handler(message.payload));
    }
    if (active) send({ type: "done", id: message.id, ok: true });
  } catch {
    send({ type: "done", id: message.id, ok: false });
  }
}
function receive({ data }: MessageEvent<HostMessage>): void {
  switch (data.type) {
    case "init":
      void initialize(data).catch(failure);
      break;
    case "probe":
      void probe(data).catch(failure);
      break;
    case "ping":
      send({ type: "pong", id: data.id });
      break;
    case "event":
      void dispatch(data);
      break;
    case "deactivate":
      void deactivate().catch(failure);
      break;
    case "reply": {
      const reply = replies.get(data.id);
      replies.delete(data.id);
      if (data.ok) reply?.resolve(data.value);
      else reply?.reject(new Error("Host rejected plugin request"));
      break;
    }
  }
}
port.onmessage = receive;
