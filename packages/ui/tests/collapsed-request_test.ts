// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { RequestLifetime } from "@otk/client";
import {
  collapsedRequest,
  requestControl,
} from "../components/collapsed-request.ts";

Deno.test("request controls respect the owner's current availability", async function requestControlAvailability() {
  let calls = 0;
  let reason: string | undefined = "Pending";
  const action = requestControl(() => calls++, () => reason);
  assertEquals(action.availability(), { available: false, reason });
  await action.run();
  assertEquals(calls, 0);
  reason = undefined;
  assertEquals(action.availability(), { available: true });
  await action.run();
  assertEquals(calls, 1);
});

Deno.test("only hidden pending requests get a collapsed frame and a compatible form uses its question", function projectCollapsedRequest() {
  const row: RequestLifetime = {
    id: "input",
    kind: "input",
    state: "pending",
    dismissed: true,
    question: { id: "input", sessionID: "s", questions: [] },
    form: {
      id: "input",
      owner: { kind: "session", sessionID: "s" },
      title: "Form",
      directory: "/p",
      fields: [],
    },
  };
  assertEquals(collapsedRequest(row), row.question);
  assertEquals(collapsedRequest({ ...row, question: undefined }), row.form);
  assertEquals(collapsedRequest({ ...row, dismissed: false }), undefined);
  assertEquals(
    collapsedRequest({ ...row, state: "settled-locally" }),
    undefined,
  );
});
