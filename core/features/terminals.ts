// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import {
  OperationFailure,
  type TerminalInfo,
  type TerminalTarget,
} from "@otk/protocol";
import {
  TerminalHost,
  TerminalRejected,
  TerminalUnavailable,
} from "../terminals/host.ts";
import type { ProcessInfo } from "../terminals/frames.ts";
import { terminalOwner } from "../terminals/ownership.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import {
  mappedReceipt,
  metadataReceipt,
  nativeEffect,
  nativeExecution,
  readExecution,
} from "../requests/policies.ts";
import { completionReceipt } from "./session-receipts.ts";
import { publicFailure } from "../requests/failures.ts";
import type { MigratingSessions } from "../requests/migrating.ts";

export function terminalInfo(process: ProcessInfo): TerminalInfo {
  if (!process.pty) throw new Error("Expected PTY metadata");
  const owner = terminalOwner(process.group_id);
  return {
    ...(owner
      ? {
        checkout: owner.dir,
        ownerSessionID: owner.session,
      }
      : {}),
    ...(owner?.target ? { target: owner.target } : {}),
    ...(owner?.instance ? { instance: owner.instance } : {}),
    id: String(process.id),
    title: process.pty.title,
    foreground: process.pty.foreground_process,
    cols: process.pty.cols,
    rows: process.pty.rows,
    status: process.lifecycle.status === "running" ? "running" : "exited",
    exitCode: process.lifecycle.status === "exited"
      ? process.lifecycle.exit_code
      : null,
    startedAt: process.started_at,
  };
}
function id(value: unknown): string {
  if (
    typeof value !== "string" || !/^[1-9][0-9]*$/.test(value) ||
    !Number.isSafeInteger(Number(value))
  ) throw new HarnessError("params", "Expected terminal ID");
  return value;
}
function dimension(value: unknown): number {
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new HarnessError("params", "Expected terminal size in cells");
  }
  return Number(value);
}
function session(p: Record<string, unknown>): { sessionID: string } {
  const value = sessionID(p)!;
  if (value.length > 512) {
    throw new HarnessError("params", "Session ID too long");
  }
  return { sessionID: value };
}
async function available<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof TerminalUnavailable) {
      throw new OperationFailure("rejected", "terminal-unavailable", cause);
    }
    if (cause instanceof TerminalRejected) {
      throw new OperationFailure("rejected", cause.code, cause);
    }
    throw cause;
  }
}

function terminalTarget(value: unknown): TerminalTarget {
  if (value === undefined || value === "host") return "host";
  if (value === "container") return value;
  throw new HarnessError(
    "params",
    "Expected host or container terminal target",
  );
}

export async function terminalScope(
  ctx: RpcContext,
  sessionID: string,
  signal?: AbortSignal,
) {
  const directory = signal
    ? (await ctx.sessionDirectories([sessionID], signal))[sessionID]
    : await ctx.sessionDirectory(sessionID);
  const target = ctx.sessionTarget(sessionID);
  return { directory, instance: target.sessionAdmission?.instanceID, target };
}

/** Fence container PTY preparation against an active session ownership migration. */
export async function prepareTerminalCreate(
  ctx: RpcContext,
  migrating: MigratingSessions,
  host: Pick<TerminalHost, "prepareCreate">,
  input: {
    sessionID: string;
    cols: number;
    rows: number;
    target: TerminalTarget;
  },
): Promise<{
  scope: Awaited<ReturnType<typeof terminalScope>>;
  launch: { argv: readonly [string, ...string[]] } | undefined;
  create: () => Promise<ProcessInfo>;
}> {
  for (;;) {
    while (migrating.isMigrating(input.sessionID)) {
      const waiting = migrating.wait(input.sessionID, ctx.execution?.signal);
      await (ctx.execution?.wait?.(waiting) ?? waiting);
    }
    const scope = await terminalScope(ctx, input.sessionID);
    const cwd = scope.directory;
    if (
      input.target === "container" && migrating.isMigrating(input.sessionID)
    ) {
      continue;
    }
    const launch = input.target === "container"
      ? scope.target.harness.capabilities.containerTerminal?.launch(
        cwd,
        "xterm-256color",
      ) ?? {
        reason: "This session does not support container terminals.",
      }
      : undefined;
    if (launch && ("reason" in launch || !scope.instance)) {
      const reason = "reason" in launch
        ? launch.reason
        : "The session has no harness instance.";
      throw new OperationFailure(
        "rejected",
        "container-terminal-unavailable",
        new Error(reason),
        { reason },
      );
    }
    const ready = available(() =>
      host.prepareCreate(
        input.sessionID,
        cwd,
        input.cols,
        input.rows,
        launch && scope.instance
          ? { argv: launch.argv, instance: scope.instance }
          : undefined,
      )
    );
    const create = await (ctx.execution?.wait?.(ready) ?? ready);
    if (launch) {
      if (migrating.isMigrating(input.sessionID)) continue;
      if (
        scope.instance &&
        ctx.sessionTarget(input.sessionID).sessionAdmission?.instanceID !==
          scope.instance
      ) {
        continue;
      }
    }
    if (launch && scope.instance) {
      await ctx.execution?.pinInstance?.(scope.instance);
    }
    return { scope, launch, create };
  }
}

export function terminalTransportFailure(
  cause: unknown,
  diagnostic: (id: string, cause: unknown) => void,
) {
  return publicFailure(cause, diagnostic, {
    actionLabel: "Attaching terminal",
  });
}

export function registerTerminals(
  rpc: RpcRegistry,
  host?: TerminalHost,
): void {
  if (!host) return;
  const parse = (value: unknown) => {
    const p = object(value);
    const checkout = text(p, "checkout", true);
    const instance = text(p, "instance", true);
    return {
      id: id(p.id),
      ...(checkout ? { checkout } : {}),
      ...(instance ? { instance } : {}),
    };
  };
  const metadata = metadataReceipt("terminal-created", parse);
  const created = mappedReceipt<"terminal-created", TerminalInfo>(
    "terminal-created",
    parse,
    ({ id, checkout, instance }) => ({ id, checkout, instance }),
    () => {
      throw new Error("Terminal results must be reacquired from the daemon");
    },
  );
  const closed = completionReceipt("terminal-closed");
  rpc.register("terminal.list", {
    params: session,
    execution: readExecution((p: { sessionID: string }) => p),
    handler: (ctx, p) =>
      available(async () =>
        (await host.list(await terminalScope(ctx, p.sessionID))).map(
          terminalInfo,
        )
      ),
  });
  rpc.register("terminal.create", {
    params: (p) => ({
      ...session(p),
      cols: dimension(p.cols),
      rows: dimension(p.rows),
      target: terminalTarget(p.target),
    }),
    execution: {
      ...nativeExecution(
        (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
        created,
      ),
      recover: async (ctx, record) => {
        if (record.receipt_kind === metadata.kind && record.scope_session) {
          const { id, checkout, instance } = metadata.restore(record);
          const scope = await terminalScope(ctx, record.scope_session);
          if (
            (!checkout || checkout === scope.directory) &&
            (!record.scope_instance || record.scope_instance === scope.instance)
          ) {
            const process = await host.owned(
              scope,
              record.scope_session,
              Number(id),
            );
            if (
              process && terminalOwner(process.group_id)?.instance === instance
            ) {
              return { state: "complete", result: terminalInfo(process) };
            }
          }
        }
        return {
          state: "pending",
          progress: { phase: "reconciling", code: "checking-outcome" },
        };
      },
    },
    async handler(ctx, p) {
      const { scope, launch, create } = await prepareTerminalCreate(
        ctx,
        rpc.migrating,
        host,
        p,
      );
      return nativeEffect(
        ctx,
        () =>
          available(async () => {
            if (
              launch &&
              (rpc.migrating.isMigrating(p.sessionID) ||
                scope.target.sessionAdmission?.active() === false ||
                scope.target.sessionAdmission?.owns(p.sessionID) === false)
            ) {
              throw new TerminalUnavailable(
                new Error("Container terminal owner has retired"),
              );
            }
            return terminalInfo(await create());
          }),
        created,
        "external",
      );
    },
  });
  rpc.register("terminal.close", {
    params: (p) => ({ ...session(p), terminalID: id(text(p, "terminalID")) }),
    execution: nativeExecution(
      (p: { sessionID: string; terminalID: string }) => ({
        sessionID: p.sessionID,
        resource: p.terminalID,
      }),
      closed,
    ),
    async handler(ctx, p) {
      const scope = await terminalScope(ctx, p.sessionID);
      const ready = available(() => host.list(scope));
      const processes = await (ctx.execution?.wait?.(ready) ?? ready);
      if (!processes.some((process) => String(process.id) === p.terminalID)) {
        throw new OperationFailure(
          "rejected",
          "not-found",
          new Error("Terminal not found"),
        );
      }
      return nativeEffect(
        ctx,
        async () => {
          await available(() => host.close(scope, Number(p.terminalID)));
          return null;
        },
        closed,
        "external",
      );
    },
  });
}
