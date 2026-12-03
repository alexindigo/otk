// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createSessionWrites, decodeSessionWrite } from "../session-writes.ts";
import type { SidecarConnection } from "../connection.ts";

Deno.test("session write publishes before preparation and rolls back only the refused choice", async () => {
  const target = { sidecarId: "local", sessionID: "tstv1-root" };
  const held = Promise.withResolvers<void>();
  const calls: string[] = [];
  const writes = createSessionWrites({
    connection: () => connection,
    failed: (error) => {
      throw error;
    },
    dispatch(_target, value) {
      calls.push(value.kind);
      return held.promise;
    },
  });
  const connection = {
    rpc: { intent: () => ({ clientID: "browser", key: "fork" }) },
  } as SidecarConnection;
  const fork = {
    kind: "fork" as const,
    sessionID: target.sessionID,
    through: "message",
  };
  const result = writes.submit(target, fork);
  assertEquals(writes.pending(target), [fork]);
  assertEquals(calls, []);
  assertEquals(writes.submit(target, fork), result);
  await Promise.resolve();
  assertEquals(calls, ["fork"]);
  held.reject(new Error("provider refused"));
  await assertRejects(() => result, Error, "provider refused");
  assertEquals(writes.pending(target), []);
});

Deno.test("saved session choices validate identity and captured inputs", () => {
  const archive = {
    kind: "archive" as const,
    sessionID: "tstv1-root",
    archived: false,
  };
  assertEquals(decodeSessionWrite(archive), archive);
  assertThrows(() => decodeSessionWrite({ ...archive, sessionID: "unknown" }));
  assertThrows(() => decodeSessionWrite({ ...archive, archived: 1 }));
});
