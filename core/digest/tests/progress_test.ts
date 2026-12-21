// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { catalogRowProgress, DigestProgress } from "../progress.ts";

Deno.test("digest catalog counts only live rows and queues only pending work", () => {
  const row = { state: "digesting", deleted_at: null, message_count: 4 };
  assertEquals(catalogRowProgress(undefined, false), undefined);
  assertEquals(catalogRowProgress({ ...row, deleted_at: 1 }, true), undefined);
  assertEquals(catalogRowProgress(row, false), { ready: true, messages: 4 });
  assertEquals(catalogRowProgress(row, true), { ready: false, messages: 4 });
  assertEquals(
    catalogRowProgress({ state: "ready", deleted_at: null }, true),
    { ready: true, messages: 0 },
  );
});

Deno.test("a removed digest row no longer contributes pending work or messages", () => {
  const progress = new DigestProgress("catalog");
  progress.row("active", "/work", true, 11);
  progress.row("deleted", "/work", false, 3);
  progress.complete();
  progress.remove("deleted");
  progress.remove("deleted");
  for (const scope of progress.values()) {
    assertEquals(
      [
        scope.phase,
        scope.eligible,
        scope.completed,
        scope.queued,
        scope.messages,
      ],
      ["ready", 1, 1, 0, 11],
    );
  }
});
