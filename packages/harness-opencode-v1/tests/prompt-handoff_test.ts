// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 4, rule 3: V1's no-admission outcomes are returned, never thrown,
// so no adapter wrapper can record them as failures.
import { assertEquals, assertRejects } from "@std/assert";
import { NativeOperationFailure as OperationFailure } from "../native-failures.ts";
import { nativeBusy, prompt, refusedBusy } from "../prompt.ts";
import type { Client } from "../client.ts";
import type { Directory } from "../directory.ts";

function port(status: string, post: () => Promise<unknown>) {
  const posts: unknown[] = [];
  const client = {
    json: () => Promise.resolve({ ses_v1: { type: status } }),
    request: (_path: string, options: { body: unknown }) => {
      posts.push(options.body);
      return post();
    },
  } as unknown as Client;
  const directory = {
    resolve: () => Promise.resolve("/repo"),
    cached: () => "/repo",
  } as unknown as Directory;
  return { posts, port: prompt(client, directory, () => {}) };
}

const input = {
  sessionID: "opcv1-ses_v1",
  messageID: "msg_v1v1v1v1v1v1v1v1v1v1v1",
  mode: "normal" as const,
  parts: [{ kind: "text" as const, text: "after the reply" }],
};

Deno.test("V1 returns a busy session as blocked before posting", async () => {
  const f = port("busy", () => Promise.resolve(null));
  assertEquals(await f.port.prompt({ ...input, delivery: "idle" }), {
    state: "blocked",
    messageID: input.messageID,
    blocker: "native-busy",
  });
  assertEquals(f.posts, []);
});

Deno.test("V1 returns native's busy refusal of the post as blocked", async () => {
  const f = port(
    "idle",
    () =>
      Promise.reject(
        new OperationFailure("rejected", "session.busy", new Error("busy")),
      ),
  );
  assertEquals(
    await f.port.prompt({ ...input, delivery: "idle" }),
    nativeBusy(input.messageID),
  );
  assertEquals(f.posts.length, 1);
});

Deno.test("V1 still throws a real refusal", async () => {
  const f = port(
    "idle",
    () =>
      Promise.reject(
        new OperationFailure("rejected", "native.rejected", new Error("no")),
      ),
  );
  await assertRejects(
    () => f.port.prompt({ ...input, delivery: "idle" }),
    OperationFailure,
  );
  assertEquals(
    refusedBusy(new OperationFailure("rejected", "native.rejected", Error())),
    false,
  );
});
