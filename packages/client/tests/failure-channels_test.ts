// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { DEFAULT_PREFS, operationFailureDetail } from "@otk/protocol";
import {
  errorFeedback,
  failureNote,
  localFailure,
  notificationFailure,
  notificationPolicy,
  operationFailure,
  operationFailureNote,
  operationNotice,
  preferenceFailure,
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

Deno.test("preference failure notice gives a public action reason and keeps private diagnostics", () => {
  const message = "Private clone exception from the preference action";
  const cause = new DOMException(message, "DataCloneError");
  const diagnostics: { id: string; error: unknown }[] = [];
  const failure = localFailure(cause, (id, error) => {
    diagnostics.push({ id, error });
  }, { action: "prefs.set" });
  const note = operationFailureNote(
    operationFailure(new RequestFailure(failure)),
  );
  assert(note);
  const shown = notificationFailure(note);
  assert(shown);
  assertEquals(diagnostics, [{ id: shown.value.diagnosticID, error: cause }]);
  assert(shown.value.diagnosticID);
  assert(shown.details?.trim());
  assert(!JSON.stringify(note).includes(message));
  assert(!shown.generic);
  assertEquals(shown.reason, "Couldn't save the preferences.");
});

Deno.test("D113: favorite failure copy is specific and keeps the diagnostic in Details", () => {
  const diagnosticID = "private-favorite-diagnostic";
  const cause = new RequestFailure({
    code: "request.params",
    retry: "new-intent",
    diagnosticID,
    diagnosticSource: "server",
    facts: {
      details: "The server could not complete the operation (request.params).",
    },
  });
  const note = operationFailureNote(
    preferenceFailure("models.favourite", cause),
  )!;
  const shown = notificationFailure(note)!;
  assertEquals(note.kind, "error");
  assertEquals(shown.target.label, "Favorite models");
  assertEquals(shown.reason, "Couldn't save the favorite.");
  assertEquals(shown.value.diagnosticID, diagnosticID);
  assertEquals(shown.details, operationFailureDetail(cause.failure));
  assert(
    ![note.title, note.body, shown.reason].join(" ").includes(diagnosticID),
  );
});

Deno.test("D113: preference fallback preserves authored reasons and known enrichment", () => {
  const cases = [
    {
      code: "request.capacity",
      reason: "Free storage before saving another favorite.",
      details: "There is no space for another favorite.",
      expected: "Free storage before saving another favorite.",
    },
    {
      code: "request.capacity",
      reason: " ",
      details: undefined,
      expected: "The server is busy. Try again when pending work finishes",
    },
    {
      code: "fixture.refused",
      details: "The preference is managed by your administrator.",
      expected: "The preference is managed by your administrator.",
    },
  ];
  for (const { code, reason, details, expected } of cases) {
    const cause = new RequestFailure({
      code,
      retry: "none",
      diagnosticID: "preference-refusal",
      facts: { reason, details, recovery: "Review your settings." },
    });
    const note = operationFailureNote(
      preferenceFailure("models.favourite", cause),
    )!;
    const shown = notificationFailure(note)!;
    assertEquals(shown.reason, expected);
    assertEquals(shown.recovery, "Review your settings.");
  }
});

Deno.test("D113: an unconfirmed favorite does not claim it was not saved", () => {
  const cause = new RequestFailure({
    code: "prefs.unconfirmed",
    retry: "none",
    diagnosticID: "preference-unconfirmed",
    facts: { outcome: "unknown" },
  });
  const note = operationFailureNote(
    preferenceFailure("models.favourite", cause),
  )!;
  const shown = notificationFailure(note)!;
  assertEquals([note.kind, note.lifetime, shown.kind], [
    "warning",
    "sticky",
    "pending",
  ]);
  assertEquals(
    shown.reason,
    "Couldn't confirm whether the favorite was saved.",
  );
});

Deno.test("D113: an opaque operation reports the outcome without exposing its cause", () => {
  const cause = new Error("Private failure context");
  const failure = localFailure(cause, () => {});
  const note = operationFailureNote(
    operationFailure(new RequestFailure(failure)),
  )!;
  const shown = notificationFailure(note)!;
  assertEquals(shown.reason, "OTK couldn't complete this action.");
  assertEquals(shown.value.diagnosticID, failure.diagnosticID);
  assert(!JSON.stringify(note).includes(cause.message));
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

Deno.test("quiet failure toast titles describe the outcome and time out", () => {
  const report = operationNotice("error", "Saving a local setting failed", {
    severity: "quiet",
  });
  const note = operationFailureNote(report)!;
  assertEquals([report.kind, note.kind, note.title, note.lifetime], [
    "error",
    "error",
    "Saving a local setting failed",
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
