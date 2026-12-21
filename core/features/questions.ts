// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { nativeEffect, readExecution } from "../requests/policies.ts";
import { completionReceipt } from "./session-receipts.ts";
import { capability } from "./session-capability.ts";
import type { RequestHandles } from "./request-handles.ts";
import { pendingRead } from "./pending-read.ts";
import { replyCustody } from "./reply-custody.ts";
import { hostsReportedReads, reportedReads } from "../reports/reads.ts";

export function register(
  rpc: RpcRegistry,
  harness: Harness,
  handles?: RequestHandles,
): void {
  const reports = hostsReportedReads(harness.core);
  if (
    !reports && !harness.capabilities.questions && !handles?.qualified &&
    !handles?.instances.expandable
  ) return;
  const answered = completionReceipt("question-replied"),
    rejected = completionReceipt("question-rejected");
  const response = replyCustody({
    scope: (p: { requestID: string; answers: string[][] }) => ({
      resource: p.requestID,
    }),
    completion: "question-replied",
    capture: (p) => ({ ...p, method: "question.reply" }),
    handles,
  });
  const rejection = replyCustody({
    scope: (id: string) => ({ resource: id }),
    completion: "question-rejected",
    capture: (requestID) => ({ requestID, method: "question.reject" }),
    handles,
  });
  const answer = async (ctx: RpcContext, id: string, answers?: string[][]) => {
    const owned = await (answers === undefined ? rejection : response).admitted(
      ctx,
    );
    if (owned) return owned.result;
    const target = handles?.route(ctx, "question", id) ?? { harness, id };
    await ctx.execution?.requireNativeReady?.(target);
    const questions = capability(target, "questions");
    const current = questions.currentQuestion;
    if (
      current &&
      !await pendingRead(
        ctx,
        target,
        (signal) => current(target.id, signal),
        true,
      )
    ) {
      throw new HarnessError("question", "Question is no longer pending");
    }
    const receipt = answers === undefined ? rejected : answered;
    return nativeEffect(ctx, async (operation) => {
      await questions.answerQuestion(target.id, answers, operation);
      return null;
    }, receipt);
  };
  rpc.register("question.list", {
    legacyCapability: reports ? undefined : "questions",
    execution: readExecution((id: string) => ({ sessionID: id }), true),
    params: (p) => sessionID(p)!,
    handler: async (ctx, id) => {
      const target = ctx.sessionTarget(id);
      const bridge = reportedReads(target.harness.core);
      await bridge?.refreshQuestions(
        id as Parameters<NonNullable<typeof bridge>["refreshQuestions"]>[0],
        ctx.execution?.signal,
      );
      await bridge?.ensureRequestCoverage?.(
        id,
        "question",
        ctx.execution?.signal,
      );
      const retained = bridge?.requestViews(id);
      const rows = retained
        ? retained.flatMap(function question(op) {
          return op.op === "question.upsert" ? [op.request] : [];
        })
        : await pendingRead(
          ctx,
          target,
          (signal) => capability(target, "questions").listQuestions(id, signal),
        );
      const owner = target.sessionAdmission;
      return handles?.qualified && owner
        ? rows.filter((row) => owner.owns(row.sessionID)).map((row) => ({
          ...row,
          id: handles.id(owner, "question", row.id, row.sessionID),
        }))
        : rows;
    },
  });
  rpc.register("question.reply", {
    legacyCapability: "questions",
    execution: response.policy,
    params(p) {
      if (
        !Array.isArray(p.answers) ||
        p.answers.some((values) =>
          !Array.isArray(values) ||
          values.some((value) => typeof value !== "string")
        )
      ) {
        throw new HarnessError("params", "Expected question answer arrays");
      }
      return {
        requestID: text(p, "requestID")!,
        answers: p.answers as string[][],
      };
    },
    handler: (ctx, p) => answer(ctx, p.requestID, p.answers),
  });
  rpc.register("question.reject", {
    legacyCapability: "questions",
    execution: rejection.policy,
    params: (p) => text(p, "requestID")!,
    handler: (ctx, id) => answer(ctx, id),
  });
}
