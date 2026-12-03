// SPDX-License-Identifier: LGPL-3.0-only
import { assertThrows } from "@std/assert";
import { assertPromptCustody } from "../support/prompt-custody.ts";

Deno.test("D85 rejects a second draft renderer alongside the authoritative prompt bubble", () => {
  assertThrows(
    () =>
      assertPromptCustody({
        composer: true,
        bubbles: 1,
        browser: true,
        serverReceipt: false,
      }),
    Error,
    "render in exactly one place",
  );
});

Deno.test("D85 rejects a retained browser copy after receipt even without a second renderer", () => {
  const queued = { composer: false, bubbles: 1, serverReceipt: true };
  assertPromptCustody({ ...queued, browser: false });
  assertThrows(
    () => assertPromptCustody({ ...queued, browser: true }),
    Error,
    "retained a mirror",
  );
  assertPromptCustody({ ...queued, browser: true, recalling: true });
});
