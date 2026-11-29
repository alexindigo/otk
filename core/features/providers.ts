// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import {
  formAnswer,
  OperationFailure,
  type ProviderAccountAction,
  type ProviderAttemptHandle,
  type ProviderLocation,
  type ProviderStart,
  randomID,
} from "@otk/protocol";
import { readExecution } from "../requests/policies.ts";
import type { RpcExecutionPolicy } from "../requests/types.ts";
import { text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import { projectPath } from "./project-scan.ts";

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
  retire(): void;
}

function unavailable(): never {
  throw new OperationFailure("rejected", "providers.attempt", undefined, {
    reason: "This sign-in attempt is no longer available. Start a new sign-in.",
  });
}

export function registerProviders(rpc: RpcRegistry, harness: Harness): void {
  const port = harness.capabilities.providers;
  if (!port) return;
  const attempts = new Map<string, Attempt>();
  function owned(ctx: RpcContext, id: string): Attempt {
    const entry = attempts.get(id);
    if (
      !entry || entry.owner !== ctx.execution?.principal ||
      entry.handle.signal.aborted
    ) unavailable();
    return entry;
  }
  rpc.register("providers.list", {
    params: location,
    execution: read(),
    handler: (ctx, p) => port.list(p, ctx.execution?.signal),
  });
  rpc.register("providers.watch", {
    params: () => ({}),
    execution: {
      kind: "lease",
      lifetime: "request",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler(ctx) {
      const request = ctx.request;
      if (!request || request.signal.aborted) return null;
      request.defer(
        port.observe(() => request.publish?.({ t: "providers.changed" })),
      );
      return null;
    },
  });
  rpc.register("providers.start", {
    execution: effect("request"),
    params(p): ProviderStart {
      const common = {
        ...location(p),
        integrationID: text(p, "integrationID")!,
      };
      const answer = p.answer === undefined ? undefined : formAnswer(p.answer);
      switch (p.kind) {
        case "key":
          return { ...common, kind: p.kind, key: text(p, "key")!, answer };
        case "oauth":
        case "external":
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
    async handler(ctx, input) {
      if (ctx.execution && (!ctx.request || ctx.request.signal.aborted)) {
        unavailable();
      }
      await ctx.execution?.beforeEffect();
      const pending = port.start(input, ctx.execution);
      const handle =
        await (ctx.execution?.wait ? ctx.execution.wait(pending) : pending);
      if (!handle) return null;
      const request = ctx.request;
      const remaining = handle.info.expires - Date.now();
      if (
        request?.signal.aborted || handle.signal.aborted ||
        !Number.isFinite(remaining) || remaining <= 0
      ) {
        await handle.cancel().catch(() => {});
        unavailable();
      }
      const id = randomID();
      function abandon() {
        retire();
        void handle!.cancel().catch(() => {});
      }
      const timer = setTimeout(abandon, Math.min(remaining, 2_147_483_647));
      const release = request?.defer(abandon);
      function retire() {
        attempts.delete(id);
        clearTimeout(timer);
        handle!.signal.removeEventListener("abort", retire);
        if (typeof release === "function") release();
      }
      handle.signal.addEventListener("abort", retire, { once: true });
      attempts.set(id, { handle, owner: ctx.execution?.principal, retire });
      return { id, info: handle.info };
    },
  });
  rpc.register("providers.status", {
    params: id,
    execution: read(),
    async handler(ctx, p) {
      const entry = owned(ctx, p.id);
      const status = await entry.handle.status(ctx.execution?.signal);
      if (status !== "pending") entry.retire();
      return status;
    },
  });
  rpc.register("providers.complete", {
    params: (p) => ({ ...id(p), code: text(p, "code")! }),
    execution: effect(),
    async handler(ctx, p) {
      const { handle } = owned(ctx, p.id);
      if (
        handle.info.kind !== "oauth" ||
        (handle.info.mode !== "code" && !handle.info.paste)
      ) {
        throw new OperationFailure("rejected", "providers.code", undefined, {
          reason: "This sign-in method does not accept a code.",
        });
      }
      await ctx.execution?.beforeEffect();
      const complete = handle.complete(p.code, ctx.execution);
      await (ctx.execution?.wait ? ctx.execution.wait(complete) : complete);
      return null;
    },
  });
  rpc.register("providers.cancel", {
    params: id,
    execution: effect(),
    async handler(ctx, p) {
      const entry = attempts.get(p.id);
      if (!entry || entry.owner !== ctx.execution?.principal) return null;
      entry.retire();
      await ctx.execution?.beforeEffect();
      const cancel = entry.handle.cancel(ctx.execution);
      await (ctx.execution?.wait ? ctx.execution.wait(cancel) : cancel);
      return null;
    },
  });
  rpc.register("providers.account", {
    execution: effect(),
    params(p): ProviderAccountAction {
      const target = {
        ...location(p),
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
    async handler(ctx, p) {
      await ctx.execution?.beforeEffect();
      const account = port.account(p, ctx.execution);
      await (ctx.execution?.wait ? ctx.execution.wait(account) : account);
      return null;
    },
  });
}
