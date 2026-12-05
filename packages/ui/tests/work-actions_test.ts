// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals } from "@std/assert";
import {
  contentActionKey,
  replyCopyTarget,
} from "../features/content-target.ts";
import { replyCopyDemand } from "../features/reply-copy.ts";

Deno.test("the same record has separate mounted action targets by placement", () => {
  const reply = { sidecarId: "local", sessionID: "s", ownerID: "reply:p" };
  const tool = { ...reply, partID: "part", callID: "call" };
  assertNotEquals(
    contentActionKey(tool),
    contentActionKey({ ...tool, placement: "workPanel" }),
  );
  assertEquals(
    contentActionKey(reply),
    contentActionKey({ ...reply, placement: "workPanel" }),
  );
});

Deno.test("reply copy captures resident source without acquiring it", () => {
  let reads = 0;
  const copy = {
    text: () => `read ${++reads}`,
    unavailable: () => "Loading text...",
  };
  const target = replyCopyTarget({ messageID: "a" }, true, copy);
  assertEquals(replyCopyTarget({}, false, copy).source, undefined);
  assertEquals(reads, 0);
  assertEquals(target.source?.(), "read 1");
});

Deno.test("reply copy demand joins acquisition and ignores retired outcomes", async () => {
  const result = Promise.withResolvers<void>();
  const states: boolean[] = [];
  let requests = 0;
  let ready = true;
  const demand = replyCopyDemand({
    ready: () => ready,
    acquire: () => {
      requests++;
      return result.promise;
    },
    failed: (value) => states.push(value),
  });
  demand.prepare();
  assertEquals(requests, 0);
  ready = false;
  demand.prepare();
  demand.prepare();
  assertEquals(requests, 1);
  demand.stop();
  result.reject(new Error("retired"));
  await result.promise.catch(() => {});
  assertEquals(states, [false]);
});
