// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { framePublication } from "../features/frame-publication.ts";

Deno.test("one frame publishes the latest stream and terminal authority cancels queued text", () => {
  const frames = new Map<number, FrameRequestCallback>();
  const values: string[] = [];
  let id = 0;
  const publication = framePublication(
    (value: string) => values.push(value),
    (callback) => (frames.set(++id, callback), id),
    (handle) => frames.delete(handle),
  );
  publication.update("one", true);
  publication.update("one two", true);
  assertEquals(frames.size, 1);
  assertEquals(values, []);
  const callback = frames.get(1)!;
  frames.delete(1);
  callback(0);
  assertEquals(values, ["one two"]);
  publication.update("superseded", true);
  publication.update("final", false);
  assertEquals(frames.size, 0);
  assertEquals(values, ["one two", "final"]);
  publication.update("unmounted", true);
  publication.clear();
  assertEquals(frames.size, 0);
});
