// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type {
  ContentSession,
  HierarchySession,
  RpcParams,
  TaskCreateCorrelation,
} from "@otk/protocol";
import type { Requests, Seen, StoreWrite, Tasks } from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import { localWrite, nativeExecution } from "../requests/policies.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import { object, text } from "../ws/params.ts";
import { projectPath } from "./project-scan.ts";
import { pendingTaskCreate, placedTaskCreate } from "./inbox-receipts.ts";
import { receiptTarget } from "./placed-target.ts";
import {
  acknowledgedCreatedSession,
  type ForkPlacement,
  placeCreatedTask,
  requireCreatedTaskMatch,
} from "./created-session-commands.ts";
import {
  admitCreated,
  decodeCreatedSession,
  encodeCreatedSession,
} from "./session-receipts.ts";

/** The receipt owns the reservation; neither the browser nor native metadata owns membership. */
export function taskCreate(
  tasks: Tasks,
  seen: Seen,
  index: IndexStore,
  principal: () => string,
  activate: (directory: string, tx: StoreWrite) => void,
  requests?: Pick<Requests, "taskCreateReservations" | "pendingTaskCreate">,
  taskProjection?: (
    ids: string[],
    roots: string[],
  ) => import("@otk/protocol").TaskProjectionReceipt,
) {
  const reservations = new Set(requests?.taskCreateReservations());
  const pending = (root: HierarchySession): boolean => {
    const marker = root.taskCreateMarker;
    const key = marker ?? root.id;
    return reservations.has(key) && !!requests?.pendingTaskCreate(
      index.projectInstance(root.id),
      root.directory,
      marker ? "marker" : "identity",
      key,
    );
  };
  const placeSession = (
    ctx: RpcContext,
    session: ContentSession,
    destination: {
      directory: string;
      taskID?: string;
      name?: string;
      reopen?: true;
    },
    tx: StoreWrite,
  ) => {
    if (destination.reopen) {
      requireCreatedTaskMatch(
        index.hierarchy.repository(session.directory) ===
          index.hierarchy.repository(destination.directory),
      );
    }
    const result = placeCreatedTask(
      tasks,
      seen,
      ctx.execution?.principal ?? principal(),
      session,
      destination,
      tx,
    );
    activate(session.directory, tx);
    return result;
  };
  return {
    pending,
    placeSession,
    async prepareFork(ctx: RpcContext, sourceID: string) {
      const { hierarchy } = index;
      if (hierarchy.node(sourceID)?.ancestry !== "complete") {
        const { identities } = ctx.sessionReads;
        const signal = ctx.execution?.signal ?? ctx.request?.signal;
        const ready = identities([sourceID], signal).then((rows) =>
          hierarchy.prepare(rows, identities, signal)
        );
        await (ctx.execution?.wait?.(ready) ?? ready);
      }
      function resolveDestination(session: ContentSession): ForkPlacement {
        const membership = hierarchy.node(sourceID)?.membership;
        if (!membership || membership.kind === "pending") {
          throw new HarnessError(
            "params",
            "Fork source ancestry is unavailable",
          );
        }
        if (membership.kind === "unassigned") {
          return { directory: session.directory };
        }
        const task = tasks.get(membership.taskID);
        requireCreatedTaskMatch(
          hierarchy.repository(session.directory) ===
            hierarchy.repository(task.directory),
        );
        return {
          directory: task.directory,
          taskID: task.id,
          reopen: true as const,
        };
      }
      // Do not dispatch a native fork before the source's task is known.
      if (hierarchy.node(sourceID)?.ancestry !== "complete") {
        throw new HarnessError("params", "Fork source ancestry is unavailable");
      }
      return function preparePlacement(session: ContentSession) {
        const placement = resolveDestination(session);
        return {
          placement,
          place: (tx: StoreWrite) =>
            placeSession(ctx, session, placement, tx).session,
        };
      };
    },
    register(rpc: RpcRegistry) {
      rpc.register("tasks.createSession", {
        execution: {
          ...nativeExecution(
            (p: RpcParams<"tasks.createSession">) =>
              "taskID" in p
                ? { resource: p.taskID }
                : { directory: p.directory },
            placedTaskCreate,
          ),
          durable: "tasks.createSession",
          checkpoint: pendingTaskCreate.validate,
          taskProjection(record) {
            const result = placedTaskCreate.restore(record);
            return taskProjection?.([result.task.id], [result.session.id]);
          },
          async recover(ctx, record, execution) {
            if (record.receipt_kind === placedTaskCreate.kind) {
              return {
                state: "complete",
                result: placedTaskCreate.restore(record),
              };
            }
            if (record.receipt_kind === pendingTaskCreate.kind) {
              const receipt = pendingTaskCreate.restore(record);
              const target = receiptTarget(ctx, record);
              const core = target.harness.core;
              let session = receipt.confirmed &&
                decodeCreatedSession(receipt.confirmed);
              if (!session) {
                const witnessed = receipt.kind === "identity"
                  ? receipt.key
                  : index.snapshotEntries().find((row) =>
                    row.owner === record.scope_instance &&
                    row.directory === receipt.directory &&
                    !row.parentID && row.taskCreateMarker === receipt.key
                  )?.id ?? await core.findTaskCreateMarker?.(
                    receipt.directory,
                    receipt.key,
                    execution.signal,
                  );
                if (witnessed) {
                  session = await ctx.sessionReads.for(target).getSession(
                    witnessed,
                    execution.signal,
                  );
                }
              }
              if (session) {
                const admitted = await admitCreated(target, session);
                if (!receipt.confirmed && execution.localCommand) {
                  await execution.checkpoint(
                    pendingTaskCreate.kind,
                    pendingTaskCreate.encode({
                      ...receipt,
                      confirmed: encodeCreatedSession(admitted),
                    }),
                  );
                }
                return {
                  state: "complete",
                  result: await place(
                    { ...ctx, execution },
                    record.scope_resource ?? undefined,
                    receipt.directory,
                    admitted,
                    receipt.name,
                    receipt.key,
                  ),
                };
              }
            }
            return {
              state: "pending",
              progress: { phase: "reconciling", code: "checking-outcome" },
            };
          },
        },
        params(p): RpcParams<"tasks.createSession"> {
          const waitFor = p.waitFor === undefined
            ? undefined
            : object(p.waitFor);
          const parent = waitFor && object(waitFor.scope);
          const kind = parent?.kind;
          if (
            waitFor && (waitFor.mode !== "container" || !parent ||
              kind !== "project" && kind !== "program" && kind !== "other" ||
              kind === "other" && parent.id !== "other")
          ) {
            throw new HarnessError("params", "Expected a container target");
          }
          const fence = waitFor && parent
            ? {
              waitFor: {
                mode: "container" as const,
                scope: {
                  kind,
                  id: text(parent, "id")!,
                } as import("@otk/protocol").ExecutionScope,
                template: text(waitFor, "template")!,
              },
            }
            : {};
          if (p.taskID !== undefined && p.directory === undefined) {
            return { taskID: text(p, "taskID")!, ...fence };
          }
          if (p.taskID === undefined && p.directory !== undefined) {
            return {
              directory: projectPath(text(p, "directory")!),
              name: text(p, "name", true),
              ...fence,
            };
          }
          throw new HarnessError(
            "params",
            "Expected exactly one session creation destination",
          );
        },
        async handler(ctx, p) {
          const taskID = "taskID" in p ? p.taskID : undefined;
          const before = "taskID" in p ? tasks.get(p.taskID) : undefined;
          const directory = "directory" in p ? p.directory : before!.directory;
          const name = "name" in p ? p.name : undefined;
          if (before?.closed) {
            throw new HarnessError("params", "The task is closed");
          }
          const execution = ctx.execution;
          const target = ctx.preparePlacedTarget
            ? await ctx.preparePlacedTarget(
              { directory, waitFor: p.waitFor },
              execution,
            )
            : ctx.placedTarget({ directory }, execution);
          await execution?.requireNativeReady?.(target);
          const current = taskID ? tasks.get(taskID) : undefined;
          if (
            current?.closed || current?.closeRevision !== before?.closeRevision
          ) {
            throw new HarnessError("params", "The task closed before creation");
          }
          const core = target.harness.core;
          const nativeID = core.reserveSessionID?.();
          const correlation: TaskCreateCorrelation = nativeID
            ? { kind: "identity", key: nativeID }
            : { kind: "marker", key: crypto.randomUUID() };
          const receipt = { ...correlation, directory, name };
          await execution?.checkpoint(
            pendingTaskCreate.kind,
            pendingTaskCreate.encode(receipt),
          );
          await execution?.beforeEffect();
          reservations.add(correlation.key);
          const creating = core.createSession(
            { directory, correlation },
            execution,
          );
          const session = await admitCreated(
            target,
            await (execution?.wait?.(creating) ?? creating),
          );
          if (nativeID && session.id !== nativeID) {
            throw new Error(
              "Native creation did not return the reserved identity",
            );
          }
          await execution?.checkpoint(
            pendingTaskCreate.kind,
            pendingTaskCreate.encode({
              ...receipt,
              confirmed: encodeCreatedSession(session),
            }),
          );
          return place(ctx, taskID, directory, session, name, receipt.key);
        },
      });
      async function place(
        ctx: RpcContext,
        taskID: string | undefined,
        directory: string,
        session: ContentSession,
        name: string | undefined,
        key: string,
      ) {
        const result = ctx.execution?.localCommand
          ? {
            task: (await acknowledgedCreatedSession(ctx.execution.localCommand({
              name: "tasks.createSession",
              input: {},
            }))).task,
            session,
          }
          : localWrite(
            ctx,
            (tx) => placeSession(ctx, session, { taskID, directory, name }, tx),
            placedTaskCreate,
          );
        reservations.delete(key);
        return result;
      }
    },
  };
}
