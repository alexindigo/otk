// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { RequestFailure } from "../failures.ts";
import {
  isTransientTranscriptReadFailure,
  transcriptReadFailureDisposition,
  transcriptRetryDelayMs,
} from "../transcript.ts";

Deno.test("transcript failures distinguish retryable outages and terminal refusals", () => {
  const failure = (
    code: string,
    retry: "same-intent" | "new-intent" | "none",
  ) => new RequestFailure({ code, retry, diagnosticID: code });
  const missing = failure("session.missing", "none");
  const terminal = failure("native.rejected", "new-intent");
  for (
    const cause of [
      failure("native.unavailable", "new-intent"),
      failure("transport.waiting", "same-intent"),
      new DOMException("History is taking longer", "TimeoutError"),
      new TypeError("Failed to fetch"),
      new Error("Connection lost"),
    ]
  ) {
    assertEquals(isTransientTranscriptReadFailure(cause), true);
    assertEquals(
      transcriptReadFailureDisposition({ cause, temperature: "screen" }),
      "transient-silent",
    );
  }
  assertEquals(
    isTransientTranscriptReadFailure(new Error("expired"), true),
    true,
  );
  assertEquals(isTransientTranscriptReadFailure(missing, true), false);
  assertEquals(isTransientTranscriptReadFailure(terminal), false);
  assertEquals(
    isTransientTranscriptReadFailure(failure("native.rejected", "none")),
    false,
  );
  for (const temperature of ["screen", "warm", "cold"] as const) {
    assertEquals(
      transcriptReadFailureDisposition({ cause: missing, temperature }),
      "terminal-missing",
    );
    assertEquals(
      transcriptReadFailureDisposition({ cause: terminal, temperature }),
      temperature === "screen" ? "surface" : "transient-silent",
    );
  }
});

Deno.test("transcript backoff grows to a bounded exponent and maximum delay", () => {
  assertEquals(
    [0, 1, 2, 3, 4, 5, 6].map((attempt) =>
      transcriptRetryDelayMs(attempt, 500)
    ),
    [500, 1000, 2000, 4000, 8000, 8000, 8000],
  );
  assertEquals(transcriptRetryDelayMs(4, 1000), 15_000);
});
