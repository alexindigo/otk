// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { decodeID, encodeID, isSessionID, isUUID, promptUUID } from "../ids.ts";

const native = "f2fc345e-21ee-4622-b647-e6a633315afa";

Deno.test("session and subagent IDs survive a round trip", () => {
  assertEquals(encodeID(native), `clav1-${native}`);
  assertEquals(decodeID(encodeID(native)), { session: native });
  assertEquals(decodeID(encodeID(native, "a1b2-x")), {
    session: native,
    agent: "a1b2-x",
  });
});

Deno.test("anything that is not a Claude session ID is refused", () => {
  for (const id of ["", "clav1-", "clav1-../x", `agyv1-${native}`]) {
    assert(!isSessionID(id));
    assertThrows(() => decodeID(id));
  }
  assertThrows(() => encodeID(native, "../up"));
});

Deno.test("a prompt always gets the same UUID, and a UUID keeps its own", async () => {
  const uuid = await promptUUID("msg_one");
  assert(isUUID(uuid));
  assertEquals(await promptUUID("msg_one"), uuid);
  assert(await promptUUID("msg_two") !== uuid);
  assertEquals(await promptUUID(native), native);
});
