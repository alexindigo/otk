// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type {
  ContentSession,
  HierarchySession,
  RpcParams,
  RpcResult,
  SessionHierarchyNode,
  TaskCreateCorrelation,
} from "@otk/protocol";
import type {
  PermissionStore,
  Requests,
  Seen,
  StoreWrite,
  Tasks,
} from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import { localWrite, nativeExecution } from "../requests/policies.ts";
import type { RpcContext, RpcRegistry, SessionTarget } from "../ws/registry.ts";
import { object, text } from "../ws/params.ts";
import { projectPath } from "./project-scan.ts";
import { pendingTaskCreate, placedTaskCreate } from "./inbox-receipts.ts";
import { readReceiptOwner, receiptTarget } from "./placed-target.ts";
import {
  admitCreated,
  decodeCreatedSession,
  encodeCreatedSession,
} from "./session-receipts.ts";
import {
  applyInitialSessionAuto,
  createdSessionApproval,
} from "./approvals.ts";

const CORRELATION_KEY_PATTERN = /^[0-9a-f-]{36}$/;

export function parseCreateCorrelationKey(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.toLowerCase();
  if (!CORRELATION_KEY_PATTERN.test(normalized)) {
    throw new HarnessError("params", "Invalid session creation correlation");
  }
  return normalized;
}

export async function findCorrelatedSession(
  ctx: RpcContext,
  target: import("../ws/registry.ts").SessionTarget,
  index: IndexStore,
  directory: string,
  correlationKey: string,
  signal?: AbortSignal,
): Promise<ContentSession | undefined> {
  const owner = target.sessionAdmission?.instanceID;
  const marked = index.snapshotEntries().find(function matchesMarker(row) {
    return (owner === undefined || row.owner === owner) &&
      row.directory === directory &&
      !row.parentID && row.taskCreateMarker === correlationKey;
  })?.id;
  const witnessed = marked ??
    await target.harness.core.findTaskCreateMarker?.(
      directory,
      correlationKey,
      signal ?? new AbortController().signal,
    );
  if (!witnessed) return undefined;
  return await ctx.sessionReads.for(target).getSession(witnessed, signal);
}

export type ForkPlacement =
  | {
    kind: "sibling-session";
    parentID: string;
    directory: string;
    taskID?: string;
    reopen?: true;
  }
  | {
    kind: "task-root";
    directory: string;
    taskID?: string;
    reopen?: true;
  };

/** Resolve where a forked session belongs as a sibling of its source:
 * - If the fork keeps the source's parent session (`parentID`), it stays under
 *   that parent session and is never promoted to a task root.
 * - Otherwise it stays as a root sibling in the source's task (or creates a
 *   new task when the source was unassigned). */
export function resolveForkPlacement(input: {
  session: Pick<ContentSession, "directory" | "parentID">;
  sourceParentID?: string;
  membership: SessionHierarchyNode["membership"];
  taskDirectory?: string;
}): ForkPlacement {
  const { session, sourceParentID, membership, taskDirectory } = input;
  if (!membership || membership.kind === "pending") {
    throw new HarnessError("params", "Fork source ancestry is unavailable");
  }
  const assigned = membership.kind === "assigned" ? membership : undefined;
  const taskID = assigned?.taskID;
  const directory = assigned
    ? taskDirectory ?? assigned.taskDirectory
    : session.directory;
  if (session.parentID !== undefined) {
    if (session.parentID !== sourceParentID) {
      throw new HarnessError(
        "params",
        "Created session does not match the captured task",
      );
    }
    return {
      kind: "sibling-session",
      parentID: session.parentID,
      directory,
      ...(taskID ? { taskID, reopen: true as const } : {}),
    };
  }
  return taskID
    ? { kind: "task-root", directory, taskID, reopen: true as const }
    : { kind: "task-root", directory };
}

/** The receipt owns the reservation; neither the browser nor native metadata owns membership. */
export function taskCreate(
  tasks: Tasks,
  seen: Seen,
  index: IndexStore,
  principal: () => string,
  activate: (directory: string, tx: StoreWrite) => void,
  requests?: Requests,
  taskProjection?: (
    ids: string[],
    roots: string[],
  ) => import("@otk/protocol").TaskProjectionReceipt,
  permissions?: PermissionStore,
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
    const { directory, taskID, name, reopen } = destination;
    const before = taskID ? tasks.get(taskID) : undefined;
    const matches = reopen
      ? index.hierarchy.repository(session.directory) ===
        index.hierarchy.repository(directory)
      : session.directory === directory;
    if (
      session.parentID || !matches || before && before.directory !== directory
    ) {
      throw new HarnessError(
        "params",
        "Created session does not match the captured task",
      );
    }
    let task = before
      ? tasks.addSession(before.id, session.id, tx)
      : tasks.create(directory, name ?? (session.title || "New task"), [
        session.id,
      ], tx);
    if (task.closed && reopen) {
      task = tasks.reopen(task.id, task.closeRevision ?? 0, session.id, tx);
    }
    seen.setOpened(
      ctx.execution?.principal ?? principal(),
      session.id,
      true,
      tx,
    );
    activate(session.directory, tx);
    return { task, session };
  };
  return {
    pending,
    placeSession,
    forkTaskProjection(sessionID: string) {
      if (!taskProjection) return undefined;
      const node = index.hierarchy.node(sessionID);
      const rootID = node?.rootID ?? sessionID;
      const taskID = tasks.owner(sessionID) ??
        (node?.membership?.kind === "assigned"
          ? node.membership.taskID
          : undefined) ??
        tasks.owner(rootID);
      const roots = rootID === sessionID ? [sessionID] : [rootID, sessionID];
      return taskID
        ? taskProjection([taskID], roots)
        : node?.membership?.kind === "unassigned"
        ? taskProjection([], roots)
        : undefined;
    },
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
      // Do not dispatch a native fork before the source's task is known.
      if (hierarchy.node(sourceID)?.ancestry !== "complete") {
        throw new HarnessError("params", "Fork source ancestry is unavailable");
      }
      return (session: ContentSession, tx: StoreWrite) => {
        const membership = hierarchy.node(sourceID)?.membership;
        const task = membership?.kind === "assigned"
          ? tasks.get(membership.taskID)
          : undefined;
        const placement = resolveForkPlacement({
          session,
          sourceParentID: index.getMetadata(sourceID)?.parentID ??
            hierarchy.identity(sourceID)?.parentID,
          membership,
          taskDirectory: task?.directory,
        });
        if (placement.kind === "sibling-session") {
          const before = placement.taskID
            ? tasks.get(placement.taskID)
            : undefined;
          const matches = index.hierarchy.repository(session.directory) ===
            index.hierarchy.repository(placement.directory);
          if (!matches || before && before.directory !== placement.directory) {
            throw new HarnessError(
              "params",
              "Created session does not match the captured task",
            );
          }
          if (before?.closed && placement.reopen) {
            tasks.reopen(
              before.id,
              before.closeRevision ?? 0,
              session.id,
              tx,
            );
          }
          seen.setOpened(
            ctx.execution?.principal ?? principal(),
            session.id,
            true,
            tx,
          );
          activate(session.directory, tx);
          return session;
        }
        return placeSession(ctx, session, placement, tx).session;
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
              let session = receipt.confirmed &&
                decodeCreatedSession(receipt.confirmed);
              if (!session) {
                const marked = receipt.kind === "identity"
                  ? receipt.key
                  : index.snapshotEntries().find((row) =>
                    row.owner === record.scope_instance &&
                    row.directory === receipt.directory &&
                    !row.parentID && row.taskCreateMarker === receipt.key
                  )?.id;
                session = await readReceiptOwner(
                  ctx,
                  record,
                  async (owner) => {
                    const witnessed = marked ??
                      await owner.harness.core.findTaskCreateMarker?.(
                        receipt.directory,
                        receipt.key,
                        execution.signal,
                      );
                    return witnessed
                      ? await ctx.sessionReads.for(owner).getSession(
                        witnessed,
                        execution.signal,
                      )
                      : undefined;
                  },
                  execution.signal,
                );
              }
              if (session) {
                return {
                  state: "complete",
                  result: place(
                    { ...ctx, execution },
                    target,
                    record.scope_resource ?? undefined,
                    receipt.directory,
                    admitCreated(target, session),
                    receipt.name,
                    receipt.key,
                    receipt.permissionAuto,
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
          const instance = text(p, "instance", true);
          const slot = text(p, "slot", true);
          if (instance !== undefined && slot !== undefined) {
            throw new HarnessError(
              "params",
              "Expected at most one adapter selector",
            );
          }
          const correlationKey = parseCreateCorrelationKey(
            text(p, "correlationKey", true),
          );
          const permissionAuto = p.permissionAuto;
          if (
            permissionAuto !== undefined && typeof permissionAuto !== "boolean"
          ) {
            throw new HarnessError(
              "params",
              "Expected a session approval choice",
            );
          }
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
          const options = {
            ...fence,
            ...(instance === undefined ? {} : { instance }),
            ...(slot === undefined ? {} : { slot }),
            ...(correlationKey === undefined ? {} : { correlationKey }),
            ...(permissionAuto === undefined ? {} : { permissionAuto }),
          };
          if (p.taskID !== undefined && p.directory === undefined) {
            return {
              taskID: text(p, "taskID")!,
              ...options,
            };
          }
          if (p.taskID === undefined && p.directory !== undefined) {
            return {
              directory: projectPath(text(p, "directory")!),
              name: text(p, "name", true),
              ...options,
            };
          }
          throw new HarnessError(
            "params",
            "Expected exactly one session creation destination",
          );
        },
        async handler(ctx, p) {
          if (p.permissionAuto !== undefined && !permissions) {
            throw new HarnessError(
              "permission",
              "Session approvals are unavailable",
            );
          }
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
              {
                directory,
                waitFor: p.waitFor,
                instance: p.instance,
                slot: p.slot,
              },
              execution,
            )
            : ctx.placedTarget(
              { directory, instance: p.instance, slot: p.slot },
              execution,
            );
          await execution?.requireNativeReady?.(target);
          const current = taskID ? tasks.get(taskID) : undefined;
          if (
            current?.closed || current?.closeRevision !== before?.closeRevision
          ) {
            throw new HarnessError("params", "The task closed before creation");
          }
          if (p.correlationKey) {
            const existing = await findCorrelatedSession(
              ctx,
              target,
              index,
              directory,
              p.correlationKey,
              execution?.signal,
            );
            if (existing) {
              const admitted = admitCreated(target, existing);
              const existingTask = tasks.list().find(function hasSession(task) {
                return task.sessions.includes(admitted.id);
              });
              if (existingTask) {
                return creationResult(target, existingTask, admitted);
              }
              return place(
                ctx,
                target,
                taskID,
                directory,
                admitted,
                name,
                p.correlationKey,
                p.permissionAuto,
              );
            }
          }
          const core = target.harness.core;
          const nativeID = core.reserveSessionID?.();
          const correlation: TaskCreateCorrelation = nativeID
            ? { kind: "identity", key: nativeID }
            : { kind: "marker", key: p.correlationKey ?? crypto.randomUUID() };
          const receipt = {
            ...correlation,
            directory,
            name,
            permissionAuto: p.permissionAuto,
          };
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
          const session = admitCreated(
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
          return place(
            ctx,
            target,
            taskID,
            directory,
            session,
            name,
            receipt.key,
            receipt.permissionAuto,
          );
        },
      });
      function creationResult(
        target: SessionTarget,
        task: RpcResult<"tasks.createSession">["task"],
        session: ContentSession,
      ): RpcResult<"tasks.createSession"> {
        if (!permissions) return { task, session };
        const instance = target.sessionAdmission?.instanceID ??
          (index.defaultInstance || "host");
        return {
          task,
          session,
          approval: createdSessionApproval(permissions, instance, session),
        };
      }
      function place(
        ctx: RpcContext,
        target: SessionTarget,
        taskID: string | undefined,
        directory: string,
        session: ContentSession,
        name: string | undefined,
        key: string,
        permissionAuto?: boolean,
      ) {
        const result = localWrite(
          ctx,
          (tx) => {
            const { task } = placeSession(
              ctx,
              session,
              { taskID, directory, name },
              tx,
            );
            if (permissionAuto !== undefined) {
              if (!permissions || index.getMetadata(session.id)?.deleted) {
                throw new HarnessError(
                  "permission",
                  "Session approvals are unavailable",
                );
              }
              applyInitialSessionAuto(
                permissions,
                target.sessionAdmission,
                session.id,
                permissionAuto,
                tx,
              );
            }
            return creationResult(target, task, session);
          },
          placedTaskCreate,
        );
        reservations.delete(key);
        return result;
      }
    },
  };
}
