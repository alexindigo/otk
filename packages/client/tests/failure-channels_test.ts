// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals } from "@std/assert";
import { DEFAULT_PREFS } from "@otk/protocol";
import {
  errorFeedback,
  failureNote,
  notificationPolicy,
  operationFailure,
  operationFailureNote,
  operationNotice,
  RequestFailure,
} from "@otk/client";

Deno.test("local notices keep distinct dismissal episodes without diagnostic IDs", () => {
  const first = errorFeedback("Could not connect", {
    actionLabel: "Checking OTK",
  })!;
  const second = errorFeedback("HTTP 401", { actionLabel: "Checking OTK" })!;
  const a = operationFailureNote(operationFailure(first))!;
  const b = operationFailureNote(operationFailure(second))!;
  assertEquals(operationFailureNote(operationFailure(first))?.id, a.id);
  assertNotEquals(a.id, b.id);
  assertNotEquals(a.dismissalKey, b.dismissalKey);
});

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

Deno.test("failure toast titles name the failed action", () => {
  const report = operationFailure(
    new RequestFailure({
      code: "fixture.read",
      retry: "none",
      diagnosticID: "title-failure",
      facts: { actionLabel: "Reading fixture" },
    }),
  );
  const note = operationFailureNote(report)!;
  assertEquals([report.kind, note.kind, note.title, note.lifetime], [
    "failure",
    "error",
    "Reading fixture failed",
    "sticky",
  ]);
});

Deno.test("conflict toast titles name what changed and stay sticky", () => {
  const report = operationFailure(
    new RequestFailure({
      code: "project.conflict",
      retry: "new-intent",
      diagnosticID: "title-conflict",
      facts: { actionLabel: "Editing project settings" },
    }),
    { severity: "quiet" },
  );
  const note = operationFailureNote(report)!;
  assertEquals([report.kind, note.kind, note.title, note.lifetime], [
    "conflict",
    "conflict",
    "Project settings changed elsewhere",
    "sticky",
  ]);
});

Deno.test("warning toast titles describe an unconfirmed outcome without calling it a failure", () => {
  const report = operationFailure(
    new RequestFailure({
      code: "send.unconfirmed",
      retry: "none",
      diagnosticID: "title-warning",
      facts: { actionLabel: "Sending message", outcome: "unknown" },
    }),
  );
  const note = operationFailureNote(report)!;
  assertEquals([report.kind, note.kind, note.title, note.lifetime], [
    "warning",
    "warning",
    "Checking whether sending message finished",
    "sticky",
  ]);
});

Deno.test("info toast titles describe the outcome and time out", () => {
  const report = operationNotice("info", "Server added");
  const note = operationFailureNote(report)!;
  assertEquals([report.kind, note.kind, note.title, note.lifetime], [
    "info",
    "info",
    "Server added",
    "timed",
  ]);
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
