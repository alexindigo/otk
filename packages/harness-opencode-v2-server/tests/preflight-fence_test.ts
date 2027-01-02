// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { isCorePromptPreflightCode } from "../native-failures.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";
import { test } from "../../../tests/support/resources.ts";

Deno.test("core preflight classifier recognizes exactly the three pre-POST fences", () => {
  for (
    const code of [
      "prompt.branch-held",
      "peer.branch-refused",
      "automation.expired",
    ]
  ) {
    assertEquals(isCorePromptPreflightCode(code), true);
  }
  for (
    const code of [
      "native.rejected",
      "session.busy",
      "",
      "peer.branch-refused-extra",
    ]
  ) {
    assertEquals(isCorePromptPreflightCode(code), false);
  }
});
for (
  const code of [
    "prompt.branch-held",
    "peer.branch-refused",
    "automation.expired",
  ]
) {
  test(`pre-POST ${code} bypasses transcript failure and HTTP session error`, async () => {
    const events: unknown[] = [];
    const sessionID = "opcv2-ses_fenced",
      messageID = "msg_12345678901234567890";
    const { host } = await hostedTranscript((path) => {
      if (path === "/api/session/ses_fenced") {
        return Response.json({
          data: {
            id: "ses_fenced",
            title: "Fenced",
            location: { directory: "/repo" },
            time: { created: 1, updated: 1 },
            agent: "build",
            model: { providerID: "fake", id: "model" },
          },
        });
      }
      if (path.endsWith("/inbox")) return Response.json({ data: [] });
      if (path.endsWith("/message")) {
        return Response.json({ data: [], cursor: {} });
      }
      return undefined;
    }, {
      content: (_id, event) => {
        if (
          event.op === "message.upsert" ||
          event.op === "session.error" &&
            (event.error || event.errorState?.observations.length)
        ) events.push(event);
      },
    });
    const failure = await assertRejects(() =>
      host.capabilities.prompt!.prompt({
        sessionID,
        messageID,
        mode: "normal",
        delivery: "queue",
        parts: [{ kind: "text", text: "not delivered" }],
        selectionEdits: [],
      }, {
        signal: new AbortController().signal,
        key: {
          key: messageID,
          clientID: "test",
          window: "test",
          origin: "api",
        },
        progress() {},
        checkpoint: () => Promise.resolve(),
        beforeEffect: () => Promise.resolve(),
        beforePrompt: () =>
          Promise.reject({
            outcome: code === "automation.expired" ? "unavailable" : "rejected",
            code,
            text: "Core prevented this POST",
          }),
      })
    );
    assert(failure && typeof failure === "object");
    assertEquals(Reflect.get(failure, "code"), code);
    assertEquals(events, []);
    const session = await host.core.getSession(sessionID);
    assertEquals(session.errorState?.observations ?? [], []);
    assertEquals(session.error, undefined);
    assertEquals(
      await host.native.transcript.requests.page(sessionID, undefined, 10),
      [],
    );
  });
}
