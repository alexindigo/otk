// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import {
  nativeEffect,
  nativeExecution,
  readExecution,
} from "../requests/policies.ts";
import { completionReceipt } from "./session-receipts.ts";
import { capability } from "./session-capability.ts";
import type { RequestHandles } from "./request-handles.ts";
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
  rpc.register("question.list", {
    legacyCapability: reports ? undefined : "questions",
    execution: readExecution((id: string) => ({ sessionID: id })),
    params: (p) => sessionID(p)!,
    handler: async (ctx, id) => {
      const target = ctx.sessionTarget(id);
      const bridge = reportedReads(target.harness.core);
      await bridge?.refreshQuestions(
        id as Parameters<NonNullable<typeof bridge>["refreshQuestions"]>[0],
        ctx.execution?.signal,
      );
      const retained = bridge?.requestViews(id);
      const rows = retained
        ? retained.flatMap(function question(op) {
          return op.op === "question.upsert" ? [op.request] : [];
        })
        : await capability(target, "questions").listQuestions(
          id,
          ctx.execution?.signal,
        );
      const owner = target.sessionAdmission;
      return handles?.qualified && owner
        ? rows.filter((row) => owner.owns(row.sessionID)).map((row) => ({
          ...row,
          id: handles.id(owner, "question", row.id),
        }))
        : rows;
    },
  });
  rpc.register("question.reply", {
    legacyCapability: "questions",
    execution: nativeExecution(
      (p: { requestID: string }) => ({ resource: p.requestID }),
      answered,
    ),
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
    handler: (ctx, p) => {
      const target = handles?.route(ctx, "question", p.requestID) ??
        { harness, id: p.requestID };
      const questions = capability(target, "questions");
      return nativeEffect(ctx, async (operation) => {
        await questions.answerQuestion(target.id, p.answers, operation);
        return null;
      }, answered);
    },
  });
  rpc.register("question.reject", {
    legacyCapability: "questions",
    execution: nativeExecution((id: string) => ({ resource: id }), rejected),
    params: (p) => text(p, "requestID")!,
    handler: (ctx, id) => {
      const target = handles?.route(ctx, "question", id) ?? { harness, id };
      const questions = capability(target, "questions");
      return nativeEffect(ctx, async (operation) => {
        await questions.answerQuestion(target.id, undefined, operation);
        return null;
      }, rejected);
    },
  });
}
