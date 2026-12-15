// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch, assertNotEquals } from "@std/assert";
import { type V2Client, V2MissingSession } from "../client.ts";
import { sessionCreation } from "../session-create.ts";

Deno.test("V2 session creation witnesses exactly the idempotency key", async function testCreationWitness() {
  const sessions = new Map<string, object>();
  const posts: string[] = [];
  const api = {
    session: {
      get({ sessionID }: { sessionID: string }) {
        const raw = sessions.get(sessionID);
        if (!raw) throw new V2MissingSession();
        return Promise.resolve(raw);
      },
      create({ id, title, location }: {
        id: string;
        title?: string;
        location: { directory: string };
      }) {
        posts.push(id);
        const raw = { id, title, location, time: { created: 1, updated: 1 } };
        sessions.set(id, raw);
        return Promise.resolve(raw);
      },
    },
  };
  const client = {
    read: (get: (api: unknown) => Promise<unknown>) => get(api),
    effect: (create: (api: unknown) => Promise<unknown>) => create(api),
    sequence: (_id: string, run: () => Promise<unknown>) => run(),
  } as unknown as V2Client;
  const creation = sessionCreation(() => client, () => {});
  const call = { signal: new AbortController().signal };
  const input = {
    workspace: { kind: "directory", path: "/repo" },
    title: "Example",
    idempotencyKey: "first",
  };
  assertEquals(creation.idempotency, "witness");
  assertEquals(await creation.find(input, call), {});
  const created = await creation.create(input, call);
  assertMatch(created.session.id, /^opcv2-ses_[a-f0-9]{26}$/);
  assertEquals(await creation.create(input, call), created);
  assertEquals(posts.length, 1);
  const restarted = sessionCreation(() => client, () => {});
  assertEquals(await restarted.find(input, call), created);
  const other = await restarted.create(
    { ...input, idempotencyKey: "second" },
    call,
  );
  assertNotEquals(other.session.id, created.session.id);
  assertEquals(posts.length, 2);
});
