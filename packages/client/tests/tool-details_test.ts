// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { BashCall, Message, Part } from "@otk/protocol";
import { createToolDetails } from "../tool-details.ts";

const turns = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const collapsedCall = (id: string, detailBytes = 2048): BashCall => ({
  tool: "bash",
  callID: `call-${id}`,
  status: "completed",
  command: "deno test",
  output: "",
  collapsed: true,
  detailBytes,
  time: { start: 1, end: 2 },
});

const fullPart = (
  id: string,
  output: string,
): Extract<Part, { kind: "tool" }> => ({
  kind: "tool",
  id,
  call: {
    tool: "bash",
    callID: `call-${id}`,
    status: "completed",
    command: "deno test",
    output,
    time: { start: 1, end: 2 },
  },
});

const message = (
  id: string,
  parts: Part[],
): Message => ({
  id,
  sessionID: "s1",
  role: "assistant",
  agent: "build",
  model: { provider: "p", model: "m" },
  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  cost: 0,
  interrupted: false,
  time: { created: 1, completed: 2 },
  parts,
});

function fixture(limit = 64) {
  const messages: Record<string, Message> = {
    m1: message("m1", [{ kind: "tool", id: "p1", call: collapsedCall("p1") }]),
    m2: message("m2", [fullPart("p2", "small")]),
  };
  const reads: {
    messageID: string;
    partID: string;
    signal: AbortSignal;
    resolve(value: { part: Part }): void;
    reject(error: unknown): void;
  }[] = [];
  const owner = createToolDetails({
    messages: () => messages,
    limit,
    load: (messageID, partID, signal) =>
      new Promise((resolve, reject) =>
        reads.push({ messageID, partID, signal, resolve, reject })
      ),
  });
  return { owner, messages, reads };
}

Deno.test("lazy tool detail fetches on retain, caches across collapse/re-expand, and skips refetch", async () => {
  const f = fixture();
  const detail = f.owner.get("m1", "p1");
  assertEquals(detail.state.state, "idle");
  assertEquals(f.reads.length, 0);

  // Expanding retains and starts a single fetch.
  const release1 = detail.retain();
  assertEquals(detail.state.state, "loading");
  await turns();
  assertEquals(f.reads.length, 1);
  assertEquals([f.reads[0].messageID, f.reads[0].partID], ["m1", "p1"]);

  // A second concurrent consumer shares the same in-flight fetch.
  const same = f.owner.get(undefined, "p1");
  assertStrictEquals(same, detail);
  const release2 = same.retain();
  await turns();
  assertEquals(f.reads.length, 1);

  const hydrated = fullPart("p1", "full output body");
  f.reads[0].resolve({ part: hydrated });
  await turns();
  assertEquals(detail.state.state, "ready");
  if (detail.state.state === "ready") {
    assert(detail.state.call.tool === "bash");
    assertEquals(detail.state.call.output, "full output body");
  }
  assertStrictEquals(f.owner.cached("p1"), hydrated.call);

  // Collapsing and re-expanding serves from cache without refetching.
  release1();
  release2();
  const release3 = f.owner.get("m1", "p1").retain();
  await turns();
  assertEquals(f.reads.length, 1);
  assertEquals(detail.state.state, "ready");
  release3();
  f.owner.stop();
});

Deno.test("closing before queued admission performs no read, and uncollapsed parts are immediately ready", async () => {
  const f = fixture();
  const d1 = f.owner.get("m1", "p1");
  const release = d1.retain();
  release();
  await turns();
  assertEquals(f.reads.length, 0);

  const d2 = f.owner.get("m2", "p2");
  assertEquals(d2.state.state, "ready");
  const rel2 = d2.retain();
  await turns();
  assertEquals(f.reads.length, 0);
  rel2();
  f.owner.stop();
});

Deno.test("failed tool detail exposes failed state and retry repeats the exact fetch", async () => {
  const f = fixture();
  const detail = f.owner.get("m1", "p1");
  const states: string[] = [];
  const off = detail.subscribe((s) => states.push(s.state));
  const release = detail.retain();
  await turns();
  assertEquals(f.reads.length, 1);

  f.reads[0].reject(new Error("offline"));
  await turns();
  assertEquals(detail.state.state, "failed");

  detail.retry();
  await turns();
  assertEquals(f.reads.length, 2);
  f.reads[1].resolve({ part: fullPart("p1", "recovered") });
  await turns();
  assertEquals(detail.state.state, "ready");
  if (detail.state.state === "ready" && detail.state.call.tool === "bash") {
    assertEquals(detail.state.call.output, "recovered");
  }
  assert(states.includes("failed") && states.at(-1) === "ready");
  off();
  release();
  f.owner.stop();
});

Deno.test("live uncollapsed update updates cache in place and sync preserves cached details when collapsed summary is unchanged", async () => {
  const f = fixture();
  const detail = f.owner.get(undefined, "p1");
  const release = detail.retain();
  await turns();
  assertEquals(f.reads[0].messageID, "m1");
  f.reads[0].resolve({ part: fullPart("p1", "initial") });
  await turns();
  assertEquals(detail.state.state, "ready");

  // Re-sync with an identical collapsed summary (e.g. reload/reconcile) keeps cached ready state.
  f.messages.m1 = message("m1", [{
    kind: "tool",
    id: "p1",
    call: collapsedCall("p1", 2048),
  }]);
  f.owner.sync();
  await turns();
  assertEquals(f.reads.length, 1);
  assertEquals(detail.state.state, "ready");

  // Live full part.upsert replaces the cached detail with zero extra fetches.
  const liveFull = fullPart("p1", "live update");
  f.messages.m1 = message("m1", [liveFull]);
  f.owner.changed("m1", "p1", liveFull);
  await turns();
  assertEquals(f.reads.length, 1);
  assertEquals(detail.state.state, "ready");
  if (detail.state.state === "ready" && detail.state.call.tool === "bash") {
    assertEquals(detail.state.call.output, "live update");
  }

  release();
  f.owner.stop();
});
