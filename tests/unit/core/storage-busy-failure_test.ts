// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { FailureCause, OperationFailure } from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import { failureNote, operationFailure, RequestFailure } from "@otk/client";
import {
  ExecutionFailure,
  publicFailure,
  storageBusyFailure,
} from "../../../core/requests/failures.ts";

Deno.test("storageBusyFailure exposes a retryable unavailable outcome and diagnostic identity", () => {
  assertEquals(storageBusyFailure("busy"), {
    code: "storage.busy",
    retry: "same-intent",
    diagnosticID: "busy",
    facts: {
      outcome: "unavailable",
      reason: "Local storage is temporarily busy. Try again shortly.",
    },
  });
  assert(storageBusyFailure().diagnosticID.length > 0);
});

Deno.test("publicFailure preserves busy context and wraps raw native contention, not semantic failures", () => {
  for (
    const native of [
      { errcode: 5 },
      { errcode: 517 },
      { errcode: 6 },
      { code: "ERR_SQLITE_ERROR", message: "database is locked" },
    ]
  ) {
    for (
      const cause of [
        native,
        new FailureCause("read", {
          actionLabel: "Loading",
          target: { sidecarId: "server" },
        }, native),
      ]
    ) {
      const reports: unknown[] = [];
      const failure = publicFailure(
        cause,
        (_id, value) => reports.push(value),
        { actionLabel: "Reading" },
      );
      assertEquals(reports, [cause]);
      assertEquals(failure.code, "storage.busy");
      assertEquals(failure.retry, "same-intent");
      assertEquals(failure.facts?.outcome, "unavailable");
      assertEquals(failure.diagnosticSource, "server");
      if (cause instanceof FailureCause) {
        assertEquals(failure.facts?.actionLabel, "Loading");
        assertEquals(failure.facts?.target?.sidecarId, "server");
      }
    }
    const unknown = publicFailure(
      new OperationFailure("unknown", "native.unknown", native),
      () => {},
    );
    assertEquals(unknown.code, "native.unknown");
    assertEquals(unknown.retry, "none");
    const explicit = publicFailure(
      new ExecutionFailure({ code: "explicit", retry: "none" }, native),
      () => {},
    );
    assertEquals(explicit.code, "explicit");
    assertEquals(explicit.retry, "none");
    const harness = publicFailure(
      Object.assign(new HarnessError("capability", "Unsupported"), {
        cause: native,
      }),
      () => {},
    );
    assertEquals(harness.code, "capability");
  }
  assertEquals(
    publicFailure(new Error("database is locked"), () => {}).code,
    "action.rejected",
  );
});

Deno.test("busy warnings never replace persistent storage degradation notes", () => {
  const busy = storageBusyFailure("busy-warning");
  assertEquals(operationFailure(new RequestFailure(busy)).kind, "warning");
  const note = failureNote(
    new RequestFailure({
      ...busy,
      facts: { ...busy.facts, target: { sidecarId: "server" } },
    }),
  )!;
  assert(note.id.startsWith("failure/"));
  for (const code of ["storage.full", "storage.io"]) {
    assertEquals(
      failureNote(
        new RequestFailure({
          ...busy,
          code,
          facts: { target: { sidecarId: "server" } },
        }),
      )!.id,
      "storage/server",
    );
  }
  assertEquals(
    failureNote(new RequestFailure({ ...busy, code: "storage.full" }))!.id,
    "storage/local",
  );
});
