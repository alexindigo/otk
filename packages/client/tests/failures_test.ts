// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  actionFeedback,
  attachmentFailure,
  createFailurePresenter,
  errorFeedback,
  FailurePresenter,
  failureValue,
  feedbackError,
  notificationFailure,
  operationFailure,
  operationFailureNote,
  RequestFailure,
} from "../mod.ts";

Deno.test("an earlier-page exception survives feedback conversion without becoming toast copy", () => {
  const cause = new Error("Invalid message coverage: secret=private-value");
  const feedback = actionFeedback(cause)!;
  const failure = notificationFailure(
    operationFailureNote(
      operationFailure(feedbackError(feedback), {
        facts: { actionLabel: "Loading earlier messages" },
      }),
    )!,
  )!;
  assertEquals(failure.heading, "Loading earlier messages failed");
  assertEquals(failure.value.diagnosticID, feedback.diagnosticID);
  assert(!failure.reason.includes("OTK has no further details"));
  assert(!JSON.stringify(failure).includes("private-value"));
});

Deno.test("a reveal failure keeps the supplied read cause in operation Details", () => {
  const reason = "The requested message page is no longer available";
  const cause = feedbackError({ kind: "error", text: reason });
  const note = operationFailureNote(operationFailure(cause, {
    facts: { actionLabel: "Revealing messages" },
  }))!;
  assertEquals(note.title, "Revealing messages failed");
  assertEquals(notificationFailure(note)?.details, reason);
});

Deno.test("attachment errors carry file identity through the app's presentation owner", () => {
  const value = attachmentFailure(
    new RequestFailure({
      code: "attachment.upload-size",
      retry: "new-intent",
      diagnosticID: "file",
    }),
    "notes.txt",
  );
  assertEquals(value && value.failure?.target, {
    label: "notes.txt",
    href: undefined,
  });
  assertEquals(value && value.failure?.heading, "Reading attachment failed");
  assertEquals(value && value.failure?.value.facts?.target, {
    label: "notes.txt",
  });
});

Deno.test("inline failure targets are view-scoped, not session-ID-only or global suppression", () => {
  const presenter = createFailurePresenter();
  const target = {
    sidecarId: "remote",
    sessionID: "opcv1-ses_one",
    label: "Captured session",
  };
  const value = {
    code: "send.refused",
    retry: "none" as const,
    diagnosticID: "scoped",
    facts: { target, reason: "Refused" },
  };
  for (const surface of ["feedback", "session", "record"] as const) {
    assertEquals(
      presenter.describe(value, { surface, view: target }).failure?.target,
      { label: "" },
    );
    for (
      const view of [{ ...target, sessionID: "opcv1-ses_other" }, {
        ...target,
        sidecarId: "other",
      }]
    ) {
      assertEquals(
        presenter.describe(value, { surface, view }).failure?.target,
        { label: "Captured session", href: "#/remote/opcv1-ses_one" },
      );
    }
  }
  const crossView = failureValue(new RequestFailure(value), {
    target: { ...target, sessionID: "opcv1-ses_other" },
  });
  assertEquals(crossView && crossView.failure?.target, {
    label: "Captured session",
    href: "#/remote/opcv1-ses_one",
  });
});

Deno.test("failure headings do not append another outcome to producer outcome titles", () => {
  const presenter = new FailurePresenter();
  for (
    const actionLabel of [
      "failed",
      "Execution failed",
      "Install dependencies failed",
    ]
  ) {
    const shown = presenter.describe({
      code: "invented",
      retry: "none",
      diagnosticID: "outcome",
      facts: { actionLabel, reason: "The request was refused" },
    });
    assertEquals(shown.failure?.heading, actionLabel);
  }
});

Deno.test("record placement omits its own session target but retains cross-session navigation", () => {
  const presenter = new FailurePresenter({
    target: (target) => ({
      label: target.label ?? "OTK",
      href: `/session/${target.sessionID}`,
    }),
  });
  const target = {
    sidecarId: "server",
    sessionID: "session",
    label: "Current session",
  };
  const failure = {
    code: "send.refused",
    retry: "none" as const,
    diagnosticID: "send",
    facts: {
      actionLabel: "Sending prompt",
      target,
      reason: "The model is unavailable",
    },
  };
  const own = presenter.describe(failure, { surface: "record", view: target });
  assertEquals(own.failure?.target, { label: "" });
  assertEquals(own.text, "Sending prompt failed: The model is unavailable.");
  const other = presenter.describe(failure, {
    surface: "record",
    view: { ...target, sessionID: "other" },
  });
  assertEquals(other.failure?.target.href, "/session/session");
  assertEquals(other.failure?.target.label, "Current session");
});

Deno.test("failure presenter derives the complete contract and optional enrichment", () => {
  const presenter = new FailurePresenter();
  const failure = {
    code: "<html>/private/db SQL session.prompt",
    retry: "none" as const,
    diagnosticID: "opaque",
  };
  assertEquals(
    presenter.present(failure).failure?.reason,
    "OTK has no further details",
  );
  assertEquals(
    new RequestFailure(failure).message,
    "Request rejected",
  );
  presenter.register(
    "credentials",
    () => ({ kind: "error", text: "Check your username and password" }),
  );
  assertEquals(
    presenter.present({ ...failure, code: "credentials" }).failure?.reason,
    "Check your username and password",
  );
});

Deno.test("text-only error feedback gains shared failure facts without losing its action or identity", () => {
  let invoked = 0;
  const original = {
    kind: "error" as const,
    text: "The server refused the request",
    identity: "captured-operation",
    diagnosticID: "captured-diagnostic",
    action: { label: "Retry response", run: () => invoked++ },
  };
  const shown = errorFeedback(original, {
    actionLabel: "Loading response",
    target: { label: "Selected session" },
  })!;
  assertEquals(shown.failure?.reason, original.text);
  assertEquals(shown.failure?.heading, "Loading response failed");
  assertEquals(shown.failure?.target.label, "Selected session");
  assertEquals(shown.failure?.value.diagnosticID, "captured-diagnostic");
  assertEquals(shown.identity, original.identity);
  shown.action?.run();
  assertEquals(invoked, 1);
  assertEquals(errorFeedback(shown), shown);
});

Deno.test("legacy error notification titles remain outcome headings rather than failing twice", () => {
  const shown = notificationFailure({
    id: "legacy-error",
    kind: "error",
    title: "Sending prompt failed",
    body: "The provider quota has been reached",
    actions: [],
  });
  assertEquals(shown?.heading, "Sending prompt failed");
  assertEquals(shown?.reason, "The provider quota has been reached");
});

Deno.test("FP1 unsupported capability is one informational notice, not a failed action", () => {
  const presenter = createFailurePresenter();
  const notice = {
    code: "queued-messages.unsupported",
    retry: "none" as const,
    diagnosticID: "missing-inbox",
    facts: {
      actionLabel: "Loading queued messages",
      target: { sessionID: "opcv2-ses_one", label: "Session one" },
      reason: "Queued messages aren't available on this server.",
    },
  };
  for (let index = 0; index < 3; index++) {
    const value = presenter.present(notice, {
      surface: "session",
      view: notice.facts.target,
    });
    assertEquals(value.kind, "info");
    assertEquals(value.text, notice.facts.reason);
    assertEquals(value.action, undefined);
    assertEquals(value.failure?.tone, "info");
    assertEquals(value.failure?.count, 1);
    assertEquals(value.failure?.recovery, undefined);
    assertEquals(value.failure?.target.label, "");
  }
});

Deno.test("FP1 informational contributions cannot downgrade an uncertain outcome", () => {
  const presenter = new FailurePresenter();
  presenter.register(
    "optional.feature",
    () => ({ kind: "info", text: "Not available" }),
  );
  const info = {
    code: "optional.feature",
    retry: "none" as const,
    diagnosticID: "info",
  };
  assertEquals(presenter.describe(info).kind, "info");
  assertEquals(presenter.describe(info).text, "Not available.");
  for (const outcome of ["unknown", "unavailable"] as const) {
    const value = presenter.describe({ ...info, facts: { outcome } });
    assertEquals(value.kind, "pending");
    assertEquals(value.failure?.tone, "neutral");
  }
  const error = presenter.describe({ ...info, code: "other.failure" });
  assertEquals(error.kind, "error");
  assertEquals(error.failure?.tone, "error");
});

// Addendum 7, rule 2: a records card counts its own failures, never the
// shared total of every card with the same wording.
Deno.test("a record card counts only its own failure; live feedback still groups", () => {
  const failure = (diagnosticID: string) => ({
    code: "native.rejected",
    retry: "new-intent" as const,
    diagnosticID,
    facts: {
      action: "session.prompt",
      reason: "Refused",
      target: { sessionID: "s" },
      outcome: "rejected" as const,
    },
  });
  const presenter = createFailurePresenter();
  for (const id of ["a", "b", "c"]) {
    const card = presenter.present(failure(id), {
      surface: "record",
      view: { sessionID: "s" },
    });
    assertEquals(card.failure?.count, 1);
    assertEquals(card.failure?.occurrences, [id]);
  }
  assertEquals(presenter.present(failure("d")).failure?.count, 4);
});
