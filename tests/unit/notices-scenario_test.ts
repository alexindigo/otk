// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { retainedNoticeMessages } from "../support/notices-scenario.ts";
import { test } from "../support/resources.ts";

test("notices scene keeps the native cancellation and separate retry record", async function notices() {
  const sessionID = "tstv1-otk";
  const records = await retainedNoticeMessages(sessionID);
  assertEquals(
    records.map((row) => [row.id, row.sessionID, row.time.created]),
    [
      ["request:frm_fixture", sessionID, 2800],
      ["record:evt_retry", sessionID, 2790],
    ],
  );
  const [cancelled, retry] = records;
  const [question] = cancelled.parts;
  assert(question.kind === "external");
  assert(question.source?.ref);
  assertEquals(question.activity?.title, "Question cancelled");
  assertEquals(question.activity?.detail, "Choose a direction");
  assertEquals(question.activity?.state?.key, "cancelled");
  const [attempt] = retry.parts;
  assert(attempt.kind === "external");
  assert(attempt.source?.ref);
  assert(attempt.runAttempt);
  assert(retry.role === "context" && retry.runStatus?.state === "retrying");
  assertEquals(retry.runStatus, {
    state: "retrying",
    turnID: "msg_retry",
    at: 2790,
    attempt: 2,
    cause: "Provider temporarily unavailable",
  });
  assert(
    JSON.stringify(attempt.activity?.body).includes(retry.runStatus.cause),
  );
});
