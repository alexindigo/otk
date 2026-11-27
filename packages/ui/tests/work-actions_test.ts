// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals } from "@std/assert";
import {
  contentActionKey,
  replyCopyTarget,
} from "../features/content-target.ts";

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

Deno.test("reply copy captures a source without acquiring it", async () => {
  let reads = 0;
  const source = () => Promise.resolve(`read ${++reads}`);
  const target = replyCopyTarget({ messageID: "a" }, true, source);
  assertEquals(replyCopyTarget({}, false, source).source, undefined);
  assertEquals(reads, 0);
  assertEquals(await target.source?.(), "read 1");
});
