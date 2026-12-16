// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { Operation } from "@otk/contract";
import { cfg } from "../../../tests/support/config.ts";
import { Client } from "../client.ts";
import { sessionCreation } from "../session-creation.ts";
import type { Session } from "../types.ts";

function nativeCreation(loseReply = false) {
  let posts = 0;
  const rows: Session[] = [];
  const client = new Client(
    cfg().harness,
    async function fetcher(request, options) {
      const url = new URL(String(request));
      const directory = url.searchParams.get("directory")!;
      if (url.pathname === "/experimental/session") {
        // An overbroad native response must still not witness another directory.
        return Promise.resolve(Response.json(rows));
      }
      assertEquals([url.pathname, options?.method], ["/session", "POST"]);
      const { metadata } = await new Response(options?.body).json();
      const session: Session = {
        id: `ses_${++posts}`,
        projectID: "project",
        title: "Task",
        time: { created: 1, updated: 1 },
        directory,
        metadata,
      };
      rows.push(session);
      return loseReply && posts === 1
        ? Promise.reject(new Error("Reply lost after native creation"))
        : Promise.resolve(Response.json(session));
    },
  );
  return { client, posts: () => posts };
}

const workspace = { kind: "directory", path: "/work" } as const;
const input = { workspace, idempotencyKey: "native-task-marker" };

Deno.test("V1 creation witness is scoped to the session directory", async function testCreateWitness() {
  const native = nativeCreation();
  const create = sessionCreation(native.client);
  const call = { signal: new AbortController().signal };
  assertEquals(create.idempotency, "witness");
  const { session } = await create.create!(input, call);
  assertEquals((await create.find!(input, call)).session, session);
  assertEquals(
    await create.find!({
      ...input,
      workspace: { ...workspace, path: "/elsewhere" },
    }, call),
    {},
  );
  assertEquals(native.posts(), 1);
});

Deno.test("V1 recovers a lost create reply without dispatching another POST", async function testLostCreateReply() {
  const native = nativeCreation(true);
  const call = { signal: new AbortController().signal };
  const failure = await assertRejects(() =>
    sessionCreation(native.client).create!(input, call)
  );
  assertEquals(Reflect.get(failure as object, "outcome"), "unknown");
  // Recreate the adapter-facing capability: only the native marker survives.
  const recovery = sessionCreation(native.client);
  const { session } = await recovery.find!(input, call);
  assertEquals(session?.id, "opcv1-ses_1");
  assertEquals((await recovery.create!(input, call)).session, session);
  assertEquals(native.posts(), 1);
});

Deno.test("V1 only crosses the create effect fence for a new native write", async function testCreateFence() {
  const native = nativeCreation();
  const create = sessionCreation(native.client);
  let fences = 0;
  const operation: Operation = {
    intent: "create",
    beforeEffect() {
      assertEquals(native.posts(), 0);
      fences++;
      return Promise.resolve();
    },
    checkpoint() {
      return Promise.resolve();
    },
    progress() {},
    wait({ until }) {
      return until;
    },
  };
  const call = { signal: new AbortController().signal, operation };
  const first = await create.create!(input, call);
  assertEquals(await create.create!(input, call), first);
  assertEquals(fences, 1);
  assertEquals(native.posts(), 1);
});
