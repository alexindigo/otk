// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DEFAULT_PREFS } from "@otk/protocol";
import {
  failureNote,
  notificationPolicy,
  operationFailure,
  operationFailureNote,
  RequestFailure,
} from "@otk/client";

Deno.test("linked failure feedback keeps existing channel preferences and on-screen suppression, without input badges", () => {
  const context = {
    focused: false,
    visible: true,
    prefs: { ...DEFAULT_PREFS, "notify.os": true, "notify.sound": true },
    open: { sidecar: "channel-fixture", session: "tstv1-session" },
  };
  const policy = notificationPolicy(() => context);
  const note = failureNote(
    new RequestFailure({
      code: "native.rejected",
      retry: "none",
      diagnosticID: "channel-proof",
      facts: {
        actionLabel: "Running session",
        target: { sidecarId: "channel-fixture", sessionID: "tstv1-session" },
        reason: "The session failed",
      },
    }),
  )!;
  assertEquals(policy(note, () => true, true).channels, ["os", "sound"]);
  context.focused = true;
  assertEquals(policy(note, () => true, true).channels, []);
});

Deno.test("operation reports stay in-page regardless of attention preferences or focus", () => {
  const target = { sidecarId: "fixture", sessionID: "tstv1-session" };
  const context = {
    focused: true,
    visible: true,
    prefs: { ...DEFAULT_PREFS, "notify.toast": false, "notify.os": true },
    open: { sidecar: target.sidecarId, session: target.sessionID },
  };
  const policy = notificationPolicy(() => context);
  const cause = new RequestFailure({
    code: "fixture.read",
    retry: "none",
    diagnosticID: "fixture-read",
    facts: { target, reason: "Could not read the fixture" },
  });
  const quiet = operationFailureNote(
    operationFailure(cause, { severity: "quiet" }),
  )!;
  const recovery = operationFailureNote(operationFailure(cause))!;
  assertEquals(quiet.lifetime, "timed");
  assertEquals(recovery.lifetime, "sticky");
  assertEquals(quiet.id, recovery.id);
  for (const focused of [true, false]) {
    context.focused = focused;
    assertEquals(policy(recovery, () => true, true).channels, ["toast"]);
    assertEquals(policy(recovery, () => true, true, true).channels, []);
  }
});
