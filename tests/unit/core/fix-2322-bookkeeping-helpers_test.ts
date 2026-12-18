// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { HarnessError } from "@otk/harness";
import {
  isMissingSessionError,
  optionalSessionDirectory,
} from "../../../core/ws/registry.ts";

Deno.test("isMissingSessionError distinguishes missing-session HarnessErrors from other errors", () => {
  assertEquals(
    isMissingSessionError(
      new HarnessError("session", "That session is no longer available."),
    ),
    true,
  );
  assertEquals(
    isMissingSessionError(new HarnessError("params", "Expected terminal")),
    false,
  );
  assertEquals(isMissingSessionError(new Error("network down")), false);
  assertEquals(isMissingSessionError(null), false);
});

Deno.test("optionalSessionDirectory returns undefined only for missing-session errors and rethrows other failures", async () => {
  assertEquals(
    await optionalSessionDirectory(
      { sessionDirectory: () => Promise.resolve("/repo") },
      "tstv1-live",
    ),
    "/repo",
  );
  assertEquals(
    await optionalSessionDirectory(
      {
        sessionDirectory: () =>
          Promise.reject(
            new HarnessError("session", "That session is no longer available."),
          ),
      },
      "tstv1-gone",
    ),
    undefined,
  );
  await assertRejects(
    () =>
      optionalSessionDirectory(
        {
          sessionDirectory: () =>
            Promise.reject(new HarnessError("params", "Invalid session")),
        },
        "tstv1-bad",
      ),
    HarnessError,
    "Invalid session",
  );
  await assertRejects(
    () =>
      optionalSessionDirectory(
        {
          sessionDirectory: () => Promise.reject(new Error("db locked")),
        },
        "tstv1-err",
      ),
    Error,
    "db locked",
  );
});
