// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import type { StoreWrite } from "@otk/store";
import type { ContentSession } from "@otk/protocol";
import { MAX_SESSION_TITLE } from "@otk/protocol";
import type { RpcContext, SessionTarget } from "../ws/registry.ts";
import type { taskCreate } from "./task-create.ts";
import {
  capability,
  recoveryTarget,
  sessionEffect,
} from "./session-capability.ts";
import {
  assertUncontestedRecovery,
  nativeExecution,
} from "../requests/policies.ts";
import {
  admitCreated,
  archivedReceipt,
  completionReceipt,
  createdReceipt,
  renamedReceipt,
  renameIntent,
  requireSessionSource,
  selectionReceipt,
} from "./session-receipts.ts";

export function register(
  rpc: RpcRegistry,
  standalone?: Harness,
  created?: (directory: string, tx?: StoreWrite) => void,
  prepareFork?: ReturnType<typeof taskCreate>["prepareFork"],
  ownedDelete?: (
    target: SessionTarget,
    sessionID: string,
  ) => void | Promise<void>,
  forkTaskProjection?: ReturnType<typeof taskCreate>["forkTaskProjection"],
): void {
  if (!standalone || standalone.capabilities.sessionArchive) {
    rpc.register("session.archive", {
      legacyCapability: "sessionArchive",
      execution: nativeExecution(
        (p: { sessionID: string }) => ({
          sessionID: p.sessionID,
          resource: "archive",
        }),
        archivedReceipt,
      ),
      params(p) {
        if (typeof p.archived !== "boolean") {
          throw new HarnessError("params", "archived must be a boolean");
        }
        return { sessionID: sessionID(p)!, archived: p.archived };
      },
      handler: (ctx, p) => {
        const target = ctx.sessionTarget(p.sessionID);
        const archive = capability(target, "sessionArchive");
        return sessionEffect(
          ctx,
          target,
          p.sessionID,
          (operation) => archive.archive(p.sessionID, p.archived, operation),
          archivedReceipt,
        );
      },
    });
  }
  if (standalone && !standalone.capabilities.sessionActions) return;
  const compacted = completionReceipt("session-compacted"),
    deleted = completionReceipt("session-deleted");
  function finish(
    ctx: RpcContext,
    value: ContentSession,
    prepare?: Awaited<ReturnType<NonNullable<typeof prepareFork>>>,
  ): ContentSession {
    return ctx.execution
      ? ctx.execution.local((tx) => {
        if (prepare) return prepare(value, tx);
        created?.(value.directory, tx);
        return value;
      }, createdReceipt.encode)
      : prepare
      ? ctx.directStore().write((tx) => prepare(value, tx))
      : (created?.(value.directory), value);
  }
  rpc.register("session.compact", {
    legacyCapability: "sessionActions",
    execution: {
      ...nativeExecution(
        (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
        compacted,
      ),
      checkpoint: (receipt) =>
        receipt.kind === selectionReceipt.kind
          ? selectionReceipt.validate(receipt)
          : compacted.validate(receipt),
    },
    params(p) {
      const model = object(p.model);
      return {
        sessionID: sessionID(p)!,
        model: {
          provider: text(model, "provider")!,
          model: text(model, "model")!,
        },
      };
    },
    handler: (ctx, p) => {
      const target = ctx.sessionTarget(p.sessionID);
      const actions = capability(target, "sessionActions");
      return sessionEffect(ctx, target, p.sessionID, async (operation) => {
        await actions.compact(p.sessionID, p.model, operation);
        return null;
      }, compacted);
    },
  });
  rpc.register("session.fork", {
    legacyCapability: "sessionActions",
    execution: {
      ...nativeExecution(
        (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
        createdReceipt,
      ),
      ...(forkTaskProjection
        ? {
          taskProjection(record) {
            if (
              record.receipt_kind !== createdReceipt.kind ||
              record.receipt_json === null
            ) return undefined;
            return forkTaskProjection(createdReceipt.restore(record).id);
          },
        }
        : {}),
      recover: async (ctx, record, execution) => {
        if (record.receipt_kind !== createdReceipt.kind) {
          return Promise.resolve({
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          });
        }
        const value = createdReceipt.restore(record);
        const target = recoveryTarget(ctx, record);
        requireSessionSource(target, value.id, value.parentID);
        const resumed = { ...ctx, execution };
        return Promise.resolve({
          state: "complete",
          result: record.state === "succeeded" ? value : await finish(
            resumed,
            value,
            await prepareFork?.(resumed, record.scope_session!),
          ),
        });
      },
    },
    params: (p) => ({
      sessionID: sessionID(p)!,
      through: p.through === undefined ? undefined : text(p, "through"),
    }),
    async handler(ctx, p) {
      const target = ctx.sessionTarget(p.sessionID);
      const actions = capability(target, "sessionActions");
      const place = await prepareFork?.(ctx, p.sessionID);
      const session = await sessionEffect(
        ctx,
        target,
        p.sessionID,
        (operation) =>
          actions.fork(p.sessionID, p.through, operation).then((value) =>
            admitCreated(target, value)
          ),
        createdReceipt,
      );
      return finish(ctx, session, place);
    },
  });
  rpc.register("session.delete", {
    legacyCapability: "sessionActions",
    execution: {
      ...nativeExecution(
        (id: string) => ({ sessionID: id, resource: "lifetime" }),
        deleted,
      ),
      recover: (ctx, record) => {
        // Completed receipts are historical results, not permission to delete
        // an identity again if it was later restored.
        if (
          record.state === "succeeded" && record.receipt_kind === deleted.kind
        ) {
          return Promise.resolve({ state: "complete", result: null });
        }
        const target = recoveryTarget(ctx, record);
        const id = record.scope_session!;
        const confirmed = record.receipt_kind === deleted.kind ||
          (target.sessionAdmission?.owns(id) ?? true) &&
            !!ctx.sessionMetadata?.(id)?.deleted;
        return Promise.resolve(
          confirmed ? { state: "complete", result: null } : {
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          },
        );
      },
    },
    params: (p) => sessionID(p)!,
    handler: (ctx, id) => {
      const target = ctx.sessionTarget(id);
      const actions = capability(target, "sessionActions");
      return sessionEffect(ctx, target, id, async (operation) => {
        await actions.remove(id, operation);
        await ownedDelete?.(target, id);
        return null;
      }, deleted);
    },
  });
  rpc.register("session.rename", {
    legacyCapability: "sessionActions",
    execution: {
      ...nativeExecution(
        (p: { sessionID: string }) => ({
          sessionID: p.sessionID,
          resource: "title",
        }),
        renamedReceipt,
      ),
      checkpoint: (receipt) =>
        receipt.kind === renameIntent.kind
          ? renameIntent.validate(receipt)
          : renamedReceipt.validate(receipt),
      recover: async (ctx, record, execution) => {
        if (record.receipt_kind === renamedReceipt.kind) {
          return { state: "complete", result: renamedReceipt.restore(record) };
        }
        if (record.receipt_kind === renameIntent.kind) {
          assertUncontestedRecovery(ctx, record);
          const expected = renameIntent.restore(record);
          const target = recoveryTarget(ctx, record, expected.sessionID);
          const current = await ctx.sessionReads.for(target).getSession(
            expected.sessionID,
            execution.signal,
          );
          requireSessionSource(target, expected.sessionID);
          assertUncontestedRecovery(ctx, record);
          if (current.title === expected.title) {
            return { state: "complete", result: current };
          }
        }
        return {
          state: "pending",
          progress: { phase: "reconciling", code: "checking-outcome" },
        };
      },
    },
    params(p) {
      const id = sessionID(p)!;
      const title = text(p, "title")!.trim();
      if (!title || title.length > MAX_SESSION_TITLE) {
        throw new HarnessError(
          "session.title",
          `title must be 1..${MAX_SESSION_TITLE} characters`,
        );
      }
      return { sessionID: id, title };
    },
    handler: async (ctx, p) => {
      const target = ctx.sessionTarget(p.sessionID);
      const actions = capability(target, "sessionActions");
      await ctx.execution?.checkpoint(
        renameIntent.kind,
        renameIntent.encode(p),
      );
      return await sessionEffect(
        ctx,
        target,
        p.sessionID,
        (operation) => actions.rename(p.sessionID, p.title, operation),
        renamedReceipt,
      );
    },
  });
}
