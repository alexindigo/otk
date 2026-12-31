// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { AdapterFailure } from "../failure.ts";
import { CodexLink } from "../link.ts";
import { handshake } from "../profile.ts";
import { type Reply, ScriptedServer } from "./server.ts";

const live = new AbortController().signal;

function fixture(replies: Record<string, Reply> = {}) {
  const server = new ScriptedServer({ ping: () => "pong", ...replies });
  const events: string[] = [];
  let changed = Promise.withResolvers<void>();
  function record(event: string) {
    events.push(event);
    changed.resolve();
    changed = Promise.withResolvers<void>();
  }
  const link = new CodexLink({
    pipe: (signal) => server.pipe(signal),
    handler: () => ({
      notification() {},
      request: () => Promise.reject(new Error("Unexpected request")),
      dropped() {},
    }),
    initialize: async (peer, signal) => void await handshake(peer, signal),
    connected: () => record("connected"),
    exited: () => record("exited"),
  });
  async function until(count: number) {
    while (events.length < count) await changed.promise;
    return events;
  }
  return { server, link, until, events };
}

Deno.test("callers share one child, and an aborted caller does not end it", async () => {
  const gate = Promise.withResolvers<void>();
  const f = fixture({
    initialize: async () => {
      await gate.promise;
      return {};
    },
  });
  const caller = new AbortController();
  const first = f.link.ready(caller.signal);
  const second = f.link.ready(live);
  caller.abort();
  await assertRejects(() => first, DOMException);
  gate.resolve();
  const peer = await second;
  assertEquals(await f.link.ready(live), peer);
  assertEquals(f.server.children.length, 1);
  assertEquals(f.server.child.ended, false);
  assertEquals(f.server.methods(), ["initialize", "initialized"]);
  await f.link.stop();
  assert(f.server.child.ended);
});

Deno.test("a child that worked is replaced as soon as it dies", async () => {
  const f = fixture();
  await (await f.link.ready(live)).call("ping", {});
  await f.server.child.exit();
  assertEquals(await f.until(3), ["connected", "exited", "connected"]);
  assertEquals(await (await f.link.ready(live)).call("ping", {}), "pong");
  assertEquals(f.server.children.length, 2);
  await f.link.stop();
});

Deno.test("a child that never worked is replaced only on demand", async () => {
  const f = fixture();
  await f.link.ready(live);
  await f.server.child.exit();
  await f.until(2);
  assertEquals(f.server.children.length, 1);
  assertEquals(f.link.peer, undefined);
  assertEquals(await (await f.link.ready(live)).call("ping", {}), "pong");
  await f.link.stop();
});

Deno.test("a failed handshake ends that child and the next call may succeed", async () => {
  let attempts = 0;
  const f = fixture({
    initialize: () => {
      if (!attempts++) throw new Error("Not ready");
      return {};
    },
  });
  await assertRejects(
    () => f.link.ready(live),
    AdapterFailure,
    "Codex is not running.",
  );
  assert(f.server.child.ended);
  await f.link.ready(live);
  assertEquals(f.events, ["connected"]);
  await f.link.stop();
});

Deno.test("stopping during the handshake ends the child and refuses later calls", async () => {
  const f = fixture({ initialize: () => new Promise(() => {}) });
  const starting = f.link.ready(live);
  const refused = assertRejects(() => starting, AdapterFailure);
  while (!f.server.methods().includes("initialize")) await Promise.resolve();
  await f.link.stop();
  await refused;
  assert(f.server.child.ended);
  await assertRejects(() => f.link.ready(live), AdapterFailure);
  assertEquals(f.events, []);
});
