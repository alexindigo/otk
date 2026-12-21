// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { cfg } from "../../../tests/support/config.ts";
import { Client } from "../client.ts";
import { Messages, type NativeMessage } from "../messages.ts";
import {
  MessagePrefetchCache,
  type PrefetchPage,
  readPrefetchedPage,
} from "../message-prefetch.ts";

Deno.test("@load @messages prefetch FIFO charges complete payloads, expires from insertion and rejects oversize", () => {
  let now = 0;
  const value: PrefetchPage = {
    page: { items: [] },
    metadata: { boundaries: [], prompt: { id: "unicode-\u00e9" } },
  };
  const probe = new MessagePrefetchCache({
    prefetchms: 10,
    prefetchbytes: 10000,
  }, () => now);
  probe.put("s", "a", value);
  const size = probe.bytes;
  const cache = new MessagePrefetchCache({
    prefetchms: 10,
    prefetchbytes: size * 2,
  }, () => now);
  cache.put("s", "a", value);
  now = 1;
  cache.put("t", "b", value);
  assertEquals(cache.bytes, size * 2);
  cache.get("a"); // Hits do not promote FIFO or renew insertion age.
  cache.put("u", "c", value);
  assertEquals(cache.get("a"), undefined);
  assertEquals(cache.get("b"), value);
  assertEquals(cache.bytes <= size * 2, true);
  cache.put("s", "huge", { page: { items: [], next: "x".repeat(size * 3) } });
  assertEquals(cache.get("huge"), undefined);
  assertEquals(cache.bytes, size * 2);
  now = 11;
  assertEquals(cache.get("b"), undefined);
  assertEquals(cache.bytes, 0);
  cache.put("s", "a", value);
  cache.put("t", "b", value);
  cache.clear("s");
  assertEquals(cache.get("a"), undefined);
  assertEquals(cache.get("b"), value);
  cache.clear();
  assertEquals(cache.bytes, 0);
});
Deno.test("V1 prefetch uses background admission and joins metadata for the same native page", async function testNativePrefetch() {
  const sessionID = "opcv1-s";
  const admissions: string[] = [];
  let releases = 0;
  const body: NativeMessage = {
    info: {
      id: "reply",
      sessionID: "s",
      role: "assistant",
      agent: "build",
      parentID: "prompt",
      time: { created: 10 },
    },
    parts: [{
      id: "text",
      sessionID: "s",
      messageID: "reply",
      type: "text",
      text: "\u00e9".repeat(70_000),
    }],
  };
  const settings = cfg();
  const client = new Client(
    settings.harness,
    function fetchPage(input) {
      const url = new URL(String(input));
      assertEquals(url.pathname, "/session/s/message");
      assertEquals(url.searchParams.get("before"), "continuation");
      assertEquals(url.searchParams.get("directory"), "/worktree");
      return Promise.resolve(Response.json([body]));
    },
    undefined,
    function admit(_signal, lane) {
      admissions.push(lane);
      return Promise.resolve(function release() {
        releases++;
      });
    },
  );
  const reader = new Messages(client, () => undefined);
  const signal = new AbortController().signal;
  const metadata = { boundaries: [] };
  const result = await readPrefetchedPage(
    reader,
    {
      sessionID,
      directory: "/worktree",
      before: "continuation",
      limit: 10,
      cutoff: "rollback",
    },
    signal,
    function readMetadata(id, turns, owned, cutoff, boundary) {
      assertEquals([id, turns, owned, cutoff, boundary], [
        sessionID,
        ["prompt"],
        signal,
        "rollback",
        { messageID: "reply", created: 10 },
      ]);
      assertEquals(releases, 1);
      return Promise.resolve(metadata);
    },
  );
  assertEquals(admissions, ["background"]);
  assertEquals(result, { page: { items: [body], next: undefined }, metadata });
});
