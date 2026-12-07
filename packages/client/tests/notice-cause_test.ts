// SPDX-License-Identifier: LGPL-3.0-only
// Plan decision 3: a notice belongs to what failed, never to the attempt.
import { assertEquals } from "@std/assert";
import type { PublicFailure } from "@otk/protocol";
import {
  noticeCause,
  noticeTarget,
  operationFailure,
  operationFailureNote,
} from "../failure-features.ts";
import { RequestFailure } from "../failures.ts";
import { readFailureNotice } from "../transcript.ts";

const failure = (
  code: string,
  facts: PublicFailure["facts"] = {},
): RequestFailure =>
  new RequestFailure({
    code,
    retry: "new-intent",
    diagnosticID: crypto.randomUUID(),
    facts,
  });
const target = (sessionID: string, label?: string) => ({
  sidecarId: "local",
  sessionID,
  ...(label ? { label } : {}),
});

Deno.test("a report without an owner's cause keeps its own identity", () => {
  const facts = { actionLabel: "Renaming session" };
  for (
    const report of [
      operationFailure(failure("x"), { facts }),
      operationFailure(failure("x"), { facts, occurrence: "mine" }),
      operationFailure(failure("x"), {
        facts,
        recover: { label: "Retry", run() {} },
      }),
    ]
  ) assertEquals(noticeCause(report), undefined);
});

Deno.test("an owner's cause wins", () => {
  const report = operationFailure(failure("x"), {
    notice: { cause: "owner/cause" },
  });
  assertEquals(noticeCause(report), "owner/cause");
});

Deno.test("the notice target is the failed session and its name", () => {
  const report = operationFailure(failure("x"), {
    facts: { target: target("ses_a", "Alpha") },
  });
  assertEquals(noticeTarget(operationFailureNote(report)!), {
    key: JSON.stringify(["local", "ses_a"]),
    label: "Alpha",
  });
});

Deno.test("a read failure's cause is its kind; only a refusal carries a revision", () => {
  const acknowledged: string[] = [];
  const plain = readFailureNotice(
    failure("native.unavailable"),
    "Loading messages",
    (revision) => acknowledged.push(revision),
  );
  assertEquals(plain, {
    cause: JSON.stringify(["read", "native.unavailable", "Loading messages"]),
  });
  const refused = readFailureNotice(
    failure("session.missing", { revision: "3" }),
    "Loading messages",
    (revision) => acknowledged.push(revision),
  );
  assertEquals(refused.revision, "3");
  assertEquals(refused.reason?.(1), "That session is no longer available.");
  assertEquals(refused.reason?.(3), "Those sessions are no longer available.");
  refused.acknowledge?.();
  assertEquals(acknowledged, ["3"]);
});
