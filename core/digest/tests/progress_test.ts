// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { catalogRowProgress, DigestProgress } from "../progress.ts";
import { combineDigestProgress } from "../../features/digest-progress.ts";
import { ProgressEstimate } from "@otk/client";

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

Deno.test("initial enumeration is finite across background scans, summary refreshes and new scopes", () => {
  const progress = new DigestProgress("owner");
  progress.enumerate();
  progress.row("root", "/work", false);
  assertEquals(progress.values()[0].eligible, null);
  progress.complete();
  assertEquals(progress.values()[0].discovery, "summaries");
  progress.update("root", false, 1);
  assertEquals(progress.values()[0].discovery, "summaries");
  progress.update("root", true, 2);
  // No progress heartbeat needs to happen between completion and new work.
  progress.enumerate();
  progress.update("root", false, 2);
  const values = progress.values();
  assertEquals(values.map((v) => [v.eligible, v.queued, v.discovery]), [
    [1, 1, "complete"],
    [1, 1, "complete"],
  ]);
  const client = new ProgressEstimate();
  client.update(values[0]);
  assertEquals(client.display("Indexing sessions", Date.now()), {
    busy: false,
    text: "",
  });
  progress.row("new", "/new", false);
  assertEquals(
    progress.values().find((v) => v.directory === "/new")?.discovery,
    "complete",
  );
});

Deno.test("initial discovery settles once each row was ready even across overlapping refreshes", () => {
  const progress = new DigestProgress("owner");
  progress.row("a", "/work", false);
  progress.row("b", "/work", false);
  progress.complete();
  progress.update("a", true, 1);
  progress.update("a", false, 1);
  progress.row("later", "/work", false);
  assertEquals(progress.values().map((scope) => scope.discovery), [
    "summaries",
    "summaries",
  ]);
  progress.update("b", true, 2);
  assertEquals(
    progress.values().map((scope) => [scope.queued, scope.discovery]),
    [[2, "complete"], [2, "complete"]],
  );
});

Deno.test("digest discovery completion is per scope and combined per live owner", () => {
  const one = new DigestProgress("one"), two = new DigestProgress("two");
  one.row("a", "/a", true);
  one.row("b", "/b", false);
  one.complete();
  const a = one.values().find((v) => v.directory === "/a")!;
  const b = one.values().find((v) => v.directory === "/b")!;
  assertEquals(a.discovery, "complete");
  assertEquals(b.discovery, "summaries");
  const pending = combineDigestProgress([one.values()[0], two.values()[0]]);
  assertEquals(pending.discovery, "enumerating");
  assertEquals(pending.eligible, null);
  two.complete();
  one.update("b", true, 1);
  assertEquals(
    combineDigestProgress([one.values()[0], two.values()[0]]).discovery,
    "complete",
  );
  const replacement = new DigestProgress("replacement");
  assertEquals(replacement.values()[0].discovery, "enumerating");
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
