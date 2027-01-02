// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { isCorePromptPreflightCode } from "../native-failures.ts";
import { observationFixture } from "../../../tests/support/error-observations.ts";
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
  test(`pre-POST ${code} retires pending prompt without native failure records`, async () => {
    const f = await observationFixture();
    const messageID = "msg_12345678901234567890";
    try {
      const failure = await assertRejects(() =>
        f.adapter.capabilities.prompt!.prompt({
          sessionID: "opcv1-case-a",
          messageID,
          mode: "normal",
          parts: [{ kind: "text", text: "not delivered" }],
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
              outcome: code === "automation.expired"
                ? "unavailable"
                : "rejected",
              code,
              text: "Core prevented this POST",
            }),
        })
      );
      assert(failure && typeof failure === "object");
      assertEquals(Reflect.get(failure, "code"), code);
      const session = await f.adapter.core.getSession("opcv1-case-a");
      assertEquals(session.errorState?.observations ?? [], []);
      assertEquals(session.error, undefined);
      assertEquals(
        f.entries.get("opcv1-case-a")?.activity?.completion?.pending?.includes(
          messageID,
        ) ?? false,
        false,
      );
      assertEquals(
        f.ops.filter(({ event }) => event.op === "message.upsert"),
        [],
      );
      assertEquals(
        f.ops.some(({ event }) =>
          event.op === "session.error" &&
          (!!event.error || !!event.errorState?.observations.length)
        ),
        false,
      );
      assertEquals(f.requests, []);
    } finally {
      await f.stop();
    }
  });
}
