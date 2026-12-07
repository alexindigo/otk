// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createSessionSubmission } from "../session-submission.ts";
import { RequestFailure } from "../failures.ts";
import { FeedbackFailure } from "../failures.ts";
import { requireCommittedSend } from "../send-outcome.ts";

Deno.test("a synchronous refusal before admission is a closed refusal, never a throw", async () => {
  let dispatched = 0;
  const submit = createSessionSubmission({
    sessionID: "session",
    directory: () => Promise.resolve("/p"),
    inbox: { visit: () => Promise.resolve() },
    beforeDispatch: () => dispatched++,
  });
  const result = await submit(() => {
    throw new RequestFailure({
      code: "source.unavailable",
      diagnosticID: "source",
      retry: "new-intent",
      facts: { reason: "Session source unavailable" },
    });
  }, "msg_refused").catch(() => ({ kind: "threw" }));
  assertEquals(result, {
    kind: "refused",
    reason: "Session source unavailable",
    failure: {
      code: "source.unavailable",
      diagnosticID: "source",
      retry: "new-intent",
      facts: { reason: "Session source unavailable" },
    },
  });
  assertEquals(dispatched, 0);
});

Deno.test("the composer adapter retains the draft and exposes failed Retry through the existing feedback owner", () => {
  let retries = 0;
  try {
    requireCommittedSend({
      kind: "failed",
      certainty: "definite",
      reason: "Native send refused",
      retry: () => retries++,
    });
    throw new Error("A failed send cannot clear a draft");
  } catch (cause) {
    if (!(cause instanceof FeedbackFailure)) throw cause;
    assertEquals(cause.feedback.failure?.reason, "Native send refused");
    assertEquals(cause.feedback.action?.label, "Retry");
    cause.feedback.action?.run();
    assertEquals(retries, 1);
  }
});

for (
  const fault of [
    "none",
    "directory",
    "promotion",
    "wrap",
    "preparation",
    "native",
  ] as const
) {
  Deno.test(`every submission returns one visible outcome after ${fault}`, async () => {
    const failure = new RequestFailure({
      code: "submission.test",
      diagnosticID: fault,
      retry: "new-intent",
      facts: { reason: `${fault} refused`, origin: "composer" },
    });
    const fail = (at: typeof fault) => {
      if (fault === at) throw failure;
    };
    const options = {
      sessionID: "session",
      directory: async () => {
        await Promise.resolve();
        fail("directory");
        return "/p";
      },
      tabs: () => ({
        ensureTask: async () => {
          await Promise.resolve();
          fail("promotion");
          return {
            id: "task",
            name: "Session",
            directory: "/p",
            sessions: ["session"],
            order: 0,
          };
        },
      }),
      inbox: {
        visit: () => Promise.resolve(),
      },
      report: () => {},
      wrap: async <T>(action: () => Promise<T>) => {
        await Promise.resolve();
        fail("wrap");
        return await action();
      },
    };
    const submit = createSessionSubmission(options);
    let draft = "Retained input", count = 0;
    {
      const result: unknown = await submit(async (...args: unknown[]) => {
        await Promise.resolve();
        fail("preparation");
        (args[1] as (() => void) | undefined)?.();
        await Promise.resolve();
        fail("native");
        return {
          outbox: {
            messageID: "native-message",
            state: { phase: "admitted" as const },
          },
        };
      }, "native-message").catch(() => ({ kind: "threw" }));
      count++;
      const outcome = result as {
        kind: string;
        messageID?: string;
        reason?: string;
        retry?: () => void;
      };
      if (outcome.kind === "accepted") draft = "";
      // The ledger's receipt is the only success; any refusal before it is
      // a closed refusal (native has nothing yet).
      const committed = fault === "none" || fault === "directory" ||
        fault === "promotion";
      assertEquals(outcome.kind, committed ? "accepted" : "refused");
      assertEquals(count, 1);
      assertEquals(draft, committed ? "" : "Retained input");
      if (committed) assertEquals(outcome.messageID, "native-message");
      else assertEquals(outcome.reason, `${fault} refused`);
      if (fault === "native") assertEquals(outcome.retry, undefined);
    }
  });
}
