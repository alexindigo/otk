// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import {
  formAnswer,
  OperationFailure,
  type ProviderAccountAction,
  type ProviderAttemptHandle,
  type ProviderDialogTarget,
  type ProviderInstanceSelector,
  type ProviderLocation,
  type ProviderStart,
  randomID,
  requestFingerprint,
  type SignInTerminalLaunch,
} from "@otk/protocol";
import { readExecution } from "../requests/policies.ts";
import type { RpcExecutionPolicy } from "../requests/types.ts";
import { text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry, SessionTarget } from "../ws/registry.ts";
import { projectPath } from "./project-scan.ts";
import { capability } from "./session-capability.ts";
import { pinTarget } from "./placed-target.ts";
import {
  TerminalHost,
  TerminalRejected,
  TerminalUnavailable,
} from "../terminals/host.ts";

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
  ctx.execution?.requireNativeReady?.(target);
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
  owner: string | undefined;
  target: SessionTarget;
  current(): boolean;
  retire(): void;
}

function unavailable(): never {
  throw new OperationFailure("rejected", "providers.attempt", undefined, {
    reason: "This sign-in attempt is no longer available. Start a new sign-in.",
  });
}

async function prepareSignInTerminal(
  host: TerminalHost | undefined,
  ctx: RpcContext,
  target: SessionTarget,
  launch: SignInTerminalLaunch | undefined,
  current: () => boolean,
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
      const terminal = await spawn();
      const lifetime = new AbortController();
      const close = function close() {
        lifetime.abort();
        return host!.closeSignIn(terminal);
      };
      if (!live()) {
        await close();
        unavailable();
      }
      return {
        signal: lifetime.signal,
        info: { kind: "terminal", terminal },
        status: () => Promise.resolve("pending"),
        complete: () => Promise.reject(new Error("Sign in in the terminal")),
        cancel: close,
      };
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
): void {
  const attempts = new Map<string, Attempt>();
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
    handler: (ctx, { instance, ...p }) =>
      capability(providerTarget(ctx, instance), "providers").list(
        p,
        ctx.execution?.signal,
      ),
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
    params(p): ProviderStart & ProviderDialogTarget {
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
      const port = capability(target, "providers");
      const terminal = input.kind === "external" && input.signIn
        ? await prepareSignInTerminal(
          terminals,
          ctx,
          target,
          port.signIn?.(input),
          current,
        )
        : undefined;
      await ctx.execution?.beforeEffect();
      check();
      const pending = port.start(input, ctx.execution);
      let handle =
        await (ctx.execution?.wait ? ctx.execution.wait(pending) : pending);
      if (terminal) {
        check();
        const start = terminal();
        handle = await (ctx.execution?.wait?.(start) ?? start);
      }
      if (!handle) return null;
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
      attempts.set(id, {
        handle,
        target,
        current,
        owner: ctx.execution?.principal,
        retire,
      });
      return { id, info: handle.info };
    },
  });
  rpc.register("providers.status", {
    legacyCapability: "providers",
    params: id,
    execution: read(),
    async handler(ctx, p) {
      const entry = owned(ctx, p.id);
      const status = await entry.handle.status(ctx.execution?.signal);
      if (!entry.current()) unavailable();
      if (status !== "pending") entry.retire();
      return status;
    },
  });
  rpc.register("providers.complete", {
    legacyCapability: "providers",
    params: (p) => ({ ...id(p), code: text(p, "code")! }),
    execution: effect(),
    async handler(ctx, p) {
      const { handle, target } = owned(ctx, p.id);
      if (
        handle.info.kind !== "oauth" ||
        (handle.info.mode !== "code" && !handle.info.paste)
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
      const complete = handle.complete(p.code, ctx.execution);
      await (ctx.execution?.wait ? ctx.execution.wait(complete) : complete);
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
      entry.retire();
      await ctx.execution?.beforeEffect();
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
      return null;
    },
  });
}
