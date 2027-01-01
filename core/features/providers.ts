// SPDX-License-Identifier: LGPL-3.0-only
import {
  createGuidedPromptTracker,
  type Harness,
  HarnessError,
} from "@otk/harness";
import type { ProviderSignIns } from "@otk/store";
import {
  type ExternalToolsCapability,
  formAnswer,
  type OperationContext,
  OperationFailure,
  type ProviderAccountAction,
  type ProviderAttemptHandle,
  type ProviderDialogTarget,
  type ProviderInstanceSelector,
  type ProviderIntegration,
  type ProviderLocation,
  type ProviderQuotaSnapshot,
  type ProviderStart,
  randomID,
  requestFingerprint,
  type SignInPromptRecognizer,
  type SignInTerminal,
  type SignInTerminalLaunch,
  type ToolSignIn,
} from "@otk/protocol";
import { readExecution } from "../requests/policies.ts";
import type { RpcExecutionPolicy } from "../requests/types.ts";
import { text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry, SessionTarget } from "../ws/registry.ts";
import type { FrameSource } from "../ws/connections.ts";
import { projectPath } from "./project-scan.ts";
import { capability } from "./session-capability.ts";
import { pinTarget } from "./placed-target.ts";
import {
  type SignInExitOutcome,
  TerminalHost,
  TerminalRejected,
  TerminalUnavailable,
} from "../terminals/host.ts";
import {
  agentModelMismatches,
  chooseSignInMethod,
  otherSignInMethod,
  providerMethodID,
} from "./provider-signin-method.ts";
import {
  deliverLoopbackCallback,
  loopbackRedirectTarget,
} from "./oauth-callback-relay.ts";

export const DEFAULT_QUOTA_CACHE_TTL_MS = 5 * 60_000;

export function retainStaleProviderQuotas(
  next: ProviderQuotaSnapshot,
  previous?: ProviderQuotaSnapshot,
): ProviderQuotaSnapshot {
  return {
    observedAt: next.observedAt,
    entries: next.entries.map((entry) => {
      const prior = previous?.entries.find((row) =>
        row.providerID === entry.providerID &&
        (row.state === "ready" || row.state === "stale")
      );
      return prior && entry.state === "unavailable"
        ? { ...prior, state: "stale", detail: "Stale - usage unavailable" }
        : entry;
    }),
  };
}

/** Cache authority belongs to the instance generation, never a requesting view. */
export function createProviderQuotaCache(now: () => number = Date.now) {
  const entries = new Map<string, {
    instance: string;
    controller: AbortController;
    value?: ProviderQuotaSnapshot;
    checkedAt?: number;
    pending?: Promise<ProviderQuotaSnapshot>;
  }>();
  function invalidate(instance?: string) {
    for (const [key, entry] of entries) {
      if (instance !== undefined && entry.instance !== instance) continue;
      entry.controller.abort();
      entries.delete(key);
    }
  }
  function read(
    instance: string,
    generation: string | undefined,
    refresh: boolean,
    load: (signal: AbortSignal) => Promise<ProviderQuotaSnapshot>,
  ): Promise<ProviderQuotaSnapshot> {
    const key = `${instance}:${generation ?? ""}`;
    // Only the current generation of an instance can retain authority.
    for (const [other, entry] of entries) {
      if (entry.instance === instance && other !== key) {
        entry.controller.abort();
        entries.delete(other);
      }
    }
    let entry = entries.get(key);
    if (!entry) {
      entry = { instance, controller: new AbortController() };
      entries.set(key, entry);
    }
    if (entry.pending) return entry.pending;
    if (
      !refresh && entry.value && entry.checkedAt !== undefined &&
      now() - entry.checkedAt < DEFAULT_QUOTA_CACHE_TTL_MS
    ) {
      return Promise.resolve(entry.value);
    }
    const owned = entry;
    owned.pending = Promise.resolve().then(async () => {
      let value: ProviderQuotaSnapshot;
      try {
        value = await load(owned.controller.signal);
      } catch {
        owned.controller.signal.throwIfAborted();
        value = {
          observedAt: now(),
          entries: (owned.value?.entries ?? []).map((row) => ({
            providerID: row.providerID,
            label: row.label,
            state: "unavailable",
            windows: [],
            detail: "Usage unavailable",
          })),
        };
      }
      owned.controller.signal.throwIfAborted();
      const next = retainStaleProviderQuotas(value, owned.value);
      if (entries.get(key) === owned) {
        owned.value = next;
        owned.checkedAt = now();
      }
      return next;
    }).finally(() => {
      owned.pending = undefined;
    });
    return owned.pending;
  }
  return { read, invalidate };
}

async function waitProviderQuotas(
  pending: Promise<ProviderQuotaSnapshot>,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  if (!signal) return await pending;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([pending, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function instanceSelector(
  p: Record<string, unknown>,
): ProviderInstanceSelector {
  return { instance: text(p, "instance", true) };
}

function providerTarget(ctx: RpcContext, instance?: string) {
  if (instance === undefined && ctx.instanceTargets().length !== 1) {
    throw new HarnessError("params", "Select a harness instance for providers");
  }
  return ctx.instanceTarget(instance);
}

function dialogSelector(p: Record<string, unknown>): ProviderDialogTarget {
  return {
    ...instanceSelector(p),
    generation: text(p, "generation", true),
    principal: text(p, "principal", true),
  };
}

async function providerDialog(
  ctx: RpcContext,
  { instance, generation, principal }: ProviderDialogTarget,
) {
  const target = pinTarget(ctx, () => providerTarget(ctx, instance));
  const captured = target.providerGeneration;
  const user = ctx.execution?.principal;
  // Welcome exposes the opaque principal, not the coordinator's username.
  const pending = user !== undefined && principal !== undefined
    ? requestFingerprint(`principal:${user}`)
    : undefined;
  const witness = pending && await (ctx.execution?.wait?.(pending) ?? pending);
  const current = () =>
    target.sessionAdmission?.active() !== false &&
    target.providerGeneration === captured;
  const check = () => {
    if (
      !current() || (generation !== undefined || principal !== undefined) &&
        (!generation || generation !== captured || !principal ||
          principal !== witness)
    ) {
      throw new OperationFailure(
        "rejected",
        "providers.dialog",
        new Error("Provider dialog generation or principal no longer matches"),
        {
          reason:
            "This provider dialog is no longer current. Reopen it in Settings.",
        },
      );
    }
  };
  check();
  await ctx.execution?.requireNativeReady?.(target);
  return { target, current, check };
}

const location = (p: Record<string, unknown>): ProviderLocation => {
  const directory = text(p, "directory", true);
  return directory ? { directory: projectPath(directory) } : {};
};
const id = (p: Record<string, unknown>) => ({ id: text(p, "id")! });
const read = <R>() => readExecution<unknown, R>(() => ({}));

function effect<P, R>(lifetime?: "request"): RpcExecutionPolicy<P, R> {
  return {
    kind: "native",
    lifetime,
    scope: () => ({}),
    // Sign-in material and attempt results must never become durable receipts.
    receipt: () => undefined,
    recover: () =>
      Promise.resolve({
        state: "pending",
        progress: { phase: "reconciling", code: "checking-outcome" },
      }),
  };
}

interface Attempt {
  handle: ProviderAttemptHandle;
  loopbackRelay: boolean;
  owner: string | undefined;
  target: SessionTarget;
  current(): boolean;
  record(): void;
  retire(): void;
}

function unavailable(): never {
  throw new OperationFailure("rejected", "providers.attempt", undefined, {
    reason: "This sign-in attempt is no longer available. Start a new sign-in.",
  });
}

export interface TerminalSignInAttemptOptions {
  terminal: SignInTerminal;
  lifetime: AbortController;
  current: () => boolean;
  waitExit: (
    signal: AbortSignal,
    onOutput?: (bytes: Uint8Array) => void,
  ) => Promise<SignInExitOutcome>;
  closeTerminal: () => Promise<void>;
  verifyTool: (
    signal: AbortSignal,
  ) => Promise<"signed-in" | "signed-out" | "unavailable">;
  bindProvider?: (signal: AbortSignal) => Promise<void>;
  recognize?: SignInPromptRecognizer;
  writeInput?: (text: string, signal?: AbortSignal) => Promise<void>;
  startingTimeoutMs?: number;
}

export function createTerminalSignInAttempt(
  options: TerminalSignInAttemptOptions,
): ProviderAttemptHandle {
  const {
    terminal,
    lifetime,
    current,
    waitExit,
    closeTerminal,
    verifyTool,
    bindProvider,
    recognize,
    writeInput,
    startingTimeoutMs,
  } = options;
  let phase: "pending" | "complete" | "failed" = "pending";
  let failureReason: string | undefined;
  let closing: Promise<void> | undefined;
  const closeOnce = () => closing ??= Promise.resolve().then(closeTerminal);
  const tracker = recognize
    ? createGuidedPromptTracker(recognize, { startingTimeoutMs })
    : undefined;
  if (tracker) {
    lifetime.signal.addEventListener("abort", () => tracker.dispose(), {
      once: true,
    });
  }

  void (async () => {
    let exit: SignInExitOutcome;
    try {
      exit = await waitExit(
        lifetime.signal,
        tracker ? (bytes) => tracker.push(bytes) : undefined,
      ).catch(
        (): SignInExitOutcome => ({ reason: "disconnected", exitCode: null }),
      );
    } finally {
      tracker?.dispose();
    }
    if (lifetime.signal.aborted || !current()) return;
    await closeOnce().catch(() => {});
    if (lifetime.signal.aborted || !current()) return;
    let evidence: "signed-in" | "signed-out" | "unavailable" = "unavailable";
    try {
      evidence = await verifyTool(lifetime.signal);
    } catch {
      evidence = "unavailable";
    }
    if (lifetime.signal.aborted || !current()) return;
    if (evidence !== "signed-in") {
      phase = "failed";
      failureReason = exit.reason === "disconnected"
        ? "The sign-in terminal disconnected before sign-in finished. Start sign-in again."
        : "Sign-in did not complete in the terminal. Review the terminal output and try again.";
      return;
    }
    if (bindProvider) {
      try {
        await bindProvider(lifetime.signal);
      } catch {
        if (lifetime.signal.aborted || !current()) return;
        phase = "failed";
        failureReason =
          "Signed in to the CLI, but connecting the provider failed. Click Connect to retry.";
        return;
      }
    }
    if (!lifetime.signal.aborted && current()) {
      phase = "complete";
    }
  })();

  return {
    signal: lifetime.signal,
    info: tracker
      ? { kind: "terminal", terminal, guided: true }
      : { kind: "terminal", terminal },
    status() {
      if (phase === "failed") {
        return Promise.reject(
          new OperationFailure("rejected", "providers.attempt", undefined, {
            reason: failureReason!,
          }),
        );
      }
      return Promise.resolve(phase);
    },
    ...(tracker ? { guided: () => tracker.state() } : {}),
    async complete(code, operation) {
      if (!tracker) {
        throw new Error("Sign in in the terminal");
      }
      const currentState = tracker.state();
      if (currentState.kind !== "ready") {
        throw new OperationFailure("rejected", "providers.code", undefined, {
          reason:
            "The sign-in prompt is not waiting for a code. Use the terminal below.",
        });
      }
      const trimmed = code.trim();
      // deno-lint-ignore no-control-regex
      if (!trimmed || /[\r\n\x00-\x1f]/.test(trimmed)) {
        throw new OperationFailure("rejected", "providers.code", undefined, {
          reason: "Paste the single-line code or callback URL.",
        });
      }
      if (!writeInput) {
        tracker.markInteractive();
        throw new OperationFailure("rejected", "providers.code", undefined, {
          reason:
            "Could not send the code to the sign-in terminal. Use the terminal below.",
        });
      }
      tracker.markSubmitting(currentState.url, currentState.inputKind);
      try {
        await writeInput(`${trimmed}\r`, operation?.signal);
      } catch (cause) {
        tracker.markInteractive();
        throw new OperationFailure("rejected", "providers.code", cause, {
          reason:
            "Could not send the code to the sign-in terminal. Use the terminal below.",
        });
      }
    },
    cancel() {
      tracker?.dispose();
      lifetime.abort();
      return closeOnce();
    },
  };
}

async function verifyExternalToolEvidence(
  tools: ExternalToolsCapability | undefined,
  toolID: string | undefined,
  signal: AbortSignal,
  fallback?: (
    signal: AbortSignal,
  ) => Promise<"signed-in" | "signed-out" | "unavailable">,
): Promise<"signed-in" | "signed-out" | "unavailable"> {
  if (tools && toolID) {
    if (tools.verify) return await tools.verify(toolID, signal);
    const pending = tools.refresh(toolID);
    if (pending) await pending;
    const state = tools.list().find((row) => row.id === toolID)?.source.state;
    if (state === "signed-in" || state === "signed-out") return state;
    if (!fallback) return "unavailable";
  }
  return fallback ? await fallback(signal) : "unavailable";
}

async function prepareSignInTerminal(
  host: TerminalHost | undefined,
  ctx: RpcContext,
  target: SessionTarget,
  launch: SignInTerminalLaunch | undefined,
  current: () => boolean,
  verifyTool: (
    signal: AbortSignal,
  ) => Promise<"signed-in" | "signed-out" | "unavailable">,
  bindProvider?: (signal: AbortSignal) => Promise<void>,
  recognize?: SignInPromptRecognizer,
) {
  const request = ctx.request;
  const instance = target.sessionAdmission?.instanceID;
  if (!host || !launch || !instance || !request) {
    throw new OperationFailure("rejected", "providers.external", undefined, {
      reason: "This instance cannot open a sign-in terminal.",
    });
  }
  const live = () => current() && !request.signal.aborted;
  const prepared = host.prepareSignIn(instance, launch, live);
  const spawn = await (ctx.execution?.wait?.(prepared) ?? prepared);
  return async function startSignInTerminal(): Promise<ProviderAttemptHandle> {
    try {
      const session = await spawn();
      const lifetime = new AbortController();
      if (!live()) {
        lifetime.abort();
        await session.close();
        unavailable();
      }
      return createTerminalSignInAttempt({
        terminal: session.terminal,
        lifetime,
        current: live,
        waitExit: session.observe,
        closeTerminal: session.close,
        verifyTool,
        bindProvider,
        recognize,
        writeInput: recognize ? session.write : undefined,
      });
    } catch (cause) {
      if (
        !(cause instanceof TerminalRejected ||
          cause instanceof TerminalUnavailable)
      ) throw cause;
      throw new OperationFailure("rejected", "providers.external", undefined, {
        reason: "The sign-in terminal could not be opened.",
      });
    }
  };
}

export function registerProviders(
  rpc: RpcRegistry,
  _harness?: Harness,
  terminals?: TerminalHost,
  history?: ProviderSignIns,
): FrameSource {
  const attempts = new Map<string, Attempt>();
  const starts = new Map<string, AbortController>();
  const quotas = createProviderQuotaCache();
  async function hostInventory(
    location: ProviderLocation,
    signal?: AbortSignal,
  ): Promise<ProviderIntegration[] | undefined> {
    try {
      return await providerTarget(rpc.context, "host").harness.capabilities
        .providers?.list(location, signal);
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }
  async function inventory(
    target: SessionTarget,
    instance: string,
    location: ProviderLocation,
    signal?: AbortSignal,
  ): Promise<ProviderIntegration[]> {
    const port = capability(target, "providers");
    const generation = target.providerGeneration;
    const rows = await port.list(location, signal);
    const connected = rows.some((row) =>
      row.connections.length > 0 && !row.connections[0].needsAuth
    );
    const [facts, host] = await Promise.all([
      connected && port.readAgentModels
        ? port.readAgentModels(location, signal).catch(() => undefined)
        : undefined,
      instance === "host"
        ? rows
        : history && rows.some((row) => row.methods.length > 1)
        ? hostInventory(location, signal)
        : undefined,
    ]);
    signal?.throwIfAborted();
    if (
      target.sessionAdmission?.active() === false ||
      target.providerGeneration !== generation
    ) {
      unavailable();
    }
    const mismatches = facts
      ? agentModelMismatches(facts.agents, facts.catalog)
      : [];
    return rows.map((row) => {
      const activeHost = host?.find(({ id }) => id === row.id)?.connections[0];
      const recorded = history?.methods("host", row.id)[0];
      const hostMethod = activeHost?.kind === "credential"
        ? activeHost.recordedMethod ??
          (activeHost.method === "key" && recorded === "key"
            ? recorded
            : undefined)
        : host === undefined
        ? recorded
        : undefined;
      const method = chooseSignInMethod(hostMethod, row.methods);
      const tried = new Set(history?.methods(instance, row.id));
      for (const connection of row.connections) {
        if (connection.kind === "credential" && connection.recordedMethod) {
          tried.add(connection.recordedMethod);
        }
      }
      // Native summaries only say "oauth". Don't claim a method for a sign-in
      // OTK didn't perform; the default is not presented as the other way.
      if (!tried.size && method) tried.add(providerMethodID(method));
      const other = otherSignInMethod(row.methods, tried);
      const issue = row.connections.length && !row.connections[0].needsAuth
        ? mismatches.find((entry) => entry.provider === row.id)
        : undefined;
      return {
        ...row,
        methods: method ? [method] : [],
        ...(other && issue
          ? {
            mismatch: { agent: issue.agent, model: issue.model, method: other },
          }
          : {}),
      };
    });
  }
  function owned(ctx: RpcContext, id: string): Attempt {
    const entry = attempts.get(id);
    if (
      !entry || entry.owner !== ctx.execution?.principal ||
      entry.handle.signal.aborted ||
      !entry.current()
    ) unavailable();
    return entry;
  }
  rpc.register("providers.list", {
    legacyCapability: "providers",
    params: (p) => ({ ...location(p), ...instanceSelector(p) }),
    execution: read(),
    async handler(ctx, { instance, ...p }) {
      const target = providerTarget(ctx, instance);
      const id = target.sessionAdmission?.instanceID ?? instance ?? "host";
      return await inventory(target, id, p, ctx.execution?.signal);
    },
  });
  rpc.register("providers.usage", {
    legacyCapability: "providers",
    params: (p) => ({ ...instanceSelector(p), refresh: p.refresh === true }),
    execution: read(),
    async handler(ctx, { instance, refresh }) {
      const target = providerTarget(ctx, instance);
      const generation = target.providerGeneration;
      const id = target.sessionAdmission?.instanceID ?? instance ?? "host";
      const port = capability(target, "providers");
      const pending = quotas.read(
        id,
        generation,
        refresh,
        (signal) =>
          port.usage
            ? port.usage(signal)
            : Promise.resolve({ observedAt: Date.now(), entries: [] }),
      );
      const value = await waitProviderQuotas(
        ctx.execution?.wait?.(pending) ?? pending,
        ctx.execution?.signal,
      );
      if (
        target.sessionAdmission?.active() === false ||
        target.providerGeneration !== generation
      ) {
        unavailable();
      }
      return value;
    },
  });
  rpc.register("providers.tools", {
    legacyCapability: "externalTools",
    params: instanceSelector,
    execution: read(),
    handler(ctx, { instance }) {
      return capability(providerTarget(ctx, instance), "externalTools").list();
    },
  });
  rpc.register("providers.tool.refresh", {
    legacyCapability: "externalTools",
    params: (p) => ({ ...instanceSelector(p), toolID: text(p, "toolID")! }),
    execution: read(),
    async handler(ctx, { instance, toolID }) {
      const pending = capability(
        providerTarget(ctx, instance),
        "externalTools",
      ).refresh(toolID);
      if (pending) await (ctx.execution?.wait?.(pending) ?? pending);
      return null;
    },
  });
  rpc.register("providers.tool.signOut", {
    legacyCapability: "externalTools",
    execution: effect(),
    params: (p) => ({ ...dialogSelector(p), toolID: text(p, "toolID")! }),
    async handler(ctx, { toolID, ...selector }) {
      const { target, check } = await providerDialog(ctx, selector);
      const tools = capability(target, "externalTools");
      if (!tools.signOut) {
        throw new OperationFailure(
          "rejected",
          "providers.tool.signOut",
          undefined,
          { reason: "This tool cannot sign out from Settings." },
        );
      }
      await ctx.execution?.beforeEffect();
      check();
      try {
        const pending = tools.signOut(toolID, ctx.execution?.signal);
        await (ctx.execution?.wait?.(pending) ?? pending);
      } catch (cause) {
        if (cause instanceof OperationFailure) throw cause;
        throw new OperationFailure(
          "rejected",
          "providers.tool.signOut",
          undefined,
          {
            reason:
              "Could not sign out of this tool. Check its status and try again.",
          },
        );
      }
      quotas.invalidate(
        target.sessionAdmission?.instanceID ?? selector.instance ?? "host",
      );
      return null;
    },
  });
  rpc.register("providers.watch", {
    legacyCapability: "providers",
    params: instanceSelector,
    execution: {
      kind: "lease",
      lifetime: "request",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler(ctx, { instance }) {
      const request = ctx.request;
      if (!request || request.signal.aborted) return null;
      const target = providerTarget(ctx, instance);
      const port = capability(target, "providers");
      request.defer(
        port.observe(() => {
          if (
            !request.signal.aborted &&
            target.sessionAdmission?.active() !== false
          ) {
            request.publish?.({
              t: "providers.changed",
              ...(instance === undefined ? {} : { instance }),
            });
          }
        }),
      );
      return null;
    },
  });
  rpc.register("providers.start", {
    legacyCapability: "providers",
    execution: effect("request"),
    params(p): (ProviderStart | ToolSignIn) & ProviderDialogTarget {
      if (p.kind === "tool") {
        return {
          ...dialogSelector(p),
          kind: "tool",
          toolID: text(p, "toolID")!,
        };
      }
      const common = {
        ...location(p),
        ...dialogSelector(p),
        integrationID: text(p, "integrationID")!,
      };
      const answer = p.answer === undefined ? undefined : formAnswer(p.answer);
      switch (p.kind) {
        case "key":
          return { ...common, kind: p.kind, key: text(p, "key")!, answer };
        case "external":
          return {
            ...common,
            kind: p.kind,
            methodID: text(p, "methodID")!,
            answer,
            ...(p.signIn === true ? { signIn: true as const } : {}),
          };
        case "oauth":
          return {
            ...common,
            kind: p.kind,
            methodID: text(p, "methodID")!,
            answer,
          };
        case "command":
          return { ...common, kind: p.kind, methodID: text(p, "methodID")! };
        default:
          throw new HarnessError("params", "Unknown connection method");
      }
    },
    async handler(ctx, { instance, generation, principal, ...input }) {
      if (ctx.execution && (!ctx.request || ctx.request.signal.aborted)) {
        unavailable();
      }
      const { target, current, check } = await providerDialog(ctx, {
        instance,
        generation,
        principal,
      });
      const instanceID = target.sessionAdmission?.instanceID ?? instance ??
        "host";
      const record = () => {
        quotas.invalidate(instanceID);
        if (input.kind !== "tool") {
          history?.record(
            instanceID,
            input.integrationID,
            input.kind === "key" ? "key" : input.methodID,
          );
        }
      };
      const port = capability(target, "providers");
      let terminal: (() => Promise<ProviderAttemptHandle>) | undefined;
      if (input.kind === "tool") {
        const tools = capability(target, "externalTools");
        terminal = await prepareSignInTerminal(
          terminals,
          ctx,
          target,
          tools.launch(input.toolID),
          current,
          (signal) => verifyExternalToolEvidence(tools, input.toolID, signal),
          undefined,
          tools.recognizer?.(input.toolID),
        );
      } else if (input.kind === "external" && input.signIn) {
        const tools = target.harness.capabilities.externalTools;
        const resolved = port.signInToolID?.(input);
        const toolID = resolved !== undefined
          ? await (ctx.execution?.wait?.(Promise.resolve(resolved)) ?? resolved)
          : undefined;
        const launch = (toolID ? tools?.launch(toolID) : undefined) ??
          port.signIn?.(input);
        const externalInput = input;
        terminal = await prepareSignInTerminal(
          terminals,
          ctx,
          target,
          launch,
          current,
          (signal) =>
            verifyExternalToolEvidence(tools, toolID, signal, async (sig) => {
              const rows = await port.list(
                externalInput.directory
                  ? { directory: externalInput.directory }
                  : {},
                sig,
              );
              const method = rows.find((row) =>
                row.id === externalInput.integrationID
              )?.methods.find((item) =>
                item.kind === "external" && item.id === externalInput.methodID
              );
              const state = method?.kind === "external"
                ? method.source?.state
                : undefined;
              return state === "signed-in" || state === "signed-out"
                ? state
                : "unavailable";
            }),
          async (signal) => {
            const bindOperation: OperationContext = {
              signal,
              key: {
                clientID: "providers.sign-in",
                key: randomID(),
                window: "providers.sign-in",
              },
              progress() {},
              beforeEffect: () => Promise.resolve(),
              checkpoint: () => Promise.resolve(),
            };
            await port.start(
              { ...externalInput, signIn: undefined },
              bindOperation,
            );
          },
          toolID ? tools?.recognizer?.(toolID) : undefined,
        );
      }
      await ctx.execution?.beforeEffect();
      check();
      const pending = input.kind === "tool"
        ? Promise.resolve(null)
        : port.start(input, ctx.execution);
      let handle =
        await (ctx.execution?.wait ? ctx.execution.wait(pending) : pending);
      if (terminal) {
        check();
        const start = terminal();
        handle = await (ctx.execution?.wait?.(start) ?? start);
      }
      if (!handle) {
        record();
        return null;
      }
      const request = ctx.request;
      const remaining = handle.info.kind === "terminal"
        ? undefined
        : handle.info.expires - Date.now();
      if (
        request?.signal.aborted || handle.signal.aborted ||
        !current() ||
        (remaining !== undefined &&
          (!Number.isFinite(remaining) || remaining <= 0))
      ) {
        await handle.cancel().catch(() => {});
        unavailable();
      }
      const id = randomID();
      function abandon() {
        retire();
        void handle!.cancel().catch(() => {});
      }
      const timer = remaining === undefined
        ? undefined
        : setTimeout(abandon, Math.min(remaining, 2_147_483_647));
      const release = request?.defer(abandon);
      function retire() {
        attempts.delete(id);
        clearTimeout(timer);
        handle!.signal.removeEventListener("abort", retire);
        if (typeof release === "function") release();
      }
      handle.signal.addEventListener("abort", retire, { once: true });
      const loopbackRelay = handle.info.kind === "oauth" &&
        handle.info.mode === "auto" &&
        !handle.info.paste &&
        !!loopbackRedirectTarget(handle.info.url);
      const info = loopbackRelay && handle.info.kind === "oauth"
        ? { ...handle.info, paste: true as const }
        : handle.info;
      attempts.set(id, {
        handle,
        loopbackRelay,
        target,
        current,
        record,
        owner: ctx.execution?.principal,
        retire,
      });
      return { id, info };
    },
  });
  rpc.register("providers.status", {
    legacyCapability: "providers",
    params: id,
    execution: read(),
    async handler(ctx, p) {
      const entry = owned(ctx, p.id);
      let status;
      try {
        status = await entry.handle.status(ctx.execution?.signal);
      } catch (cause) {
        if (
          cause instanceof OperationFailure &&
          cause.code === "providers.attempt"
        ) {
          entry.retire();
        }
        throw cause;
      }
      if (!entry.current()) unavailable();
      if (status === "complete") entry.record();
      if (status !== "pending") entry.retire();
      return status;
    },
  });
  rpc.register("providers.guided", {
    legacyCapability: "providers",
    params: id,
    execution: read(),
    handler(ctx, p) {
      return owned(ctx, p.id).handle.guided?.() ?? null;
    },
  });
  rpc.register("providers.complete", {
    legacyCapability: "providers",
    params: (p) => ({ ...id(p), code: text(p, "code")! }),
    execution: effect(),
    async handler(ctx, p) {
      const { handle, target, loopbackRelay } = owned(ctx, p.id);
      const guidedTerminal = handle.info.kind === "terminal" &&
        handle.info.guided === true;
      if (
        !guidedTerminal &&
        (handle.info.kind !== "oauth" ||
          (handle.info.mode !== "code" && !handle.info.paste && !loopbackRelay))
      ) {
        throw new OperationFailure("rejected", "providers.code", undefined, {
          reason: "This sign-in method does not accept a code.",
        });
      }
      if (target.sessionAdmission) {
        ctx.execution?.pinInstance?.(target.sessionAdmission.instanceID);
      }
      await ctx.execution?.beforeEffect();
      owned(ctx, p.id);
      const complete = loopbackRelay && handle.info.kind === "oauth"
        ? deliverLoopbackCallback(
          handle.info.url,
          p.code,
          undefined,
          ctx.execution?.signal,
        )
        : handle.complete(p.code, ctx.execution);
      await (ctx.execution?.wait ? ctx.execution.wait(complete) : complete);
      quotas.invalidate(target.sessionAdmission?.instanceID ?? "host");
      return null;
    },
  });
  rpc.register("providers.cancel", {
    legacyCapability: "providers",
    params: id,
    execution: effect(),
    async handler(ctx, p) {
      const entry = attempts.get(p.id);
      if (!entry || entry.owner !== ctx.execution?.principal) return null;
      if (entry.target.sessionAdmission) {
        ctx.execution?.pinInstance?.(entry.target.sessionAdmission.instanceID);
      }
      await ctx.execution?.beforeEffect();
      entry.retire();
      const cancel = entry.handle.cancel(ctx.execution);
      await (ctx.execution?.wait ? ctx.execution.wait(cancel) : cancel);
      return null;
    },
  });
  rpc.register("providers.account", {
    legacyCapability: "providers",
    execution: effect(),
    params(p): ProviderAccountAction & ProviderDialogTarget {
      const target = {
        ...location(p),
        ...dialogSelector(p),
        integrationID: text(p, "integrationID")!,
        connectionID: text(p, "connectionID")!,
      };
      if (p.kind === "rename") {
        return { ...target, kind: p.kind, label: text(p, "label")! };
      }
      if (p.kind === "activate" || p.kind === "remove") {
        return { ...target, kind: p.kind };
      }
      throw new HarnessError("params", "Unknown account action");
    },
    async handler(ctx, { instance, generation, principal, ...p }) {
      const { target, check } = await providerDialog(ctx, {
        instance,
        generation,
        principal,
      });
      const port = capability(target, "providers");
      await ctx.execution?.beforeEffect();
      check();
      const account = port.account(p, ctx.execution);
      await (ctx.execution?.wait ? ctx.execution.wait(account) : account);
      quotas.invalidate(
        target.sessionAdmission?.instanceID ?? instance ?? "host",
      );
      return null;
    },
  });
  return {
    instanceConnection(instance, state) {
      quotas.invalidate(instance);
      starts.get(instance)?.abort();
      if (state !== "connected") return;
      const controller = new AbortController();
      starts.set(instance, controller);
      // Don't block readiness or wait for a Settings client to check the
      // default location. A user's location still owns its own read.
      void Promise.resolve().then(async () => {
        if (controller.signal.aborted) return;
        const target = providerTarget(rpc.context, instance);
        const port = target.harness.capabilities.providers;
        if (!port?.readAgentModels) return;
        await inventory(target, instance, {}, controller.signal);
      }).catch(() => {}).finally(() => {
        if (starts.get(instance) === controller) starts.delete(instance);
      });
    },
    listen: () => () => {},
    close() {
      quotas.invalidate();
      for (const controller of starts.values()) controller.abort();
      starts.clear();
    },
  };
}
