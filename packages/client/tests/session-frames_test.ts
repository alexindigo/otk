// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ServerFrame } from "@otk/protocol";
import { sessionFrameObserver } from "../session-frames.ts";

Deno.test("the session receives accepted frames in order and server removals", () => {
  const events: unknown[] = [];
  const observer = sessionFrameObserver({
    receive: (id, frame) => void events.push([id, frame.t]),
    removeServer: (id) => void events.push([id, "removed"]),
  });
  const snapshot: ServerFrame = { t: "index.snapshot", rev: 1, entries: [] };
  const patch: ServerFrame = {
    t: "index.patch",
    rev: 9,
    ops: [],
  };
  observer.frame!("local", snapshot, true);
  observer.frame!("local", patch, false);
  observer.frame!("remote", snapshot, true);
  observer.removed!("remote");
  assertEquals(events, [
    ["local", "index.snapshot"],
    ["remote", "index.snapshot"],
    ["remote", "removed"],
  ]);
});
