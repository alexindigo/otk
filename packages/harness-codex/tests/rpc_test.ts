// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { CodexError, CodexPeer, encodeFrame, readFrames } from "../rpc.ts";
import { type Reply, ScriptedServer } from "./server.ts";

const live = new AbortController().signal;

async function connect(replies: Record<string, Reply> = {}) {
  const server = new ScriptedServer(replies);
  const notes: string[] = [], dropped: string[] = [];
  const run = await server.pipe(live);
  const peer = new CodexPeer(run.stdout, run.stdin, {
    notification(method) {
      if (method === "bad") throw new Error("Unreadable");
      notes.push(method);
    },
    request(id, method) {
      if (method !== "ask") return Promise.reject(new CodexError(-32601));
      return Promise.resolve({ id });
    },
    dropped: (method) => dropped.push(method),
  });
  return { server, peer, notes, dropped };
}

function chunks(...values: Uint8Array[]) {
  return ReadableStream.from(values);
}

Deno.test("Codex messages carry no JSON-RPC version in either direction", async () => {
  assertEquals(
    new TextDecoder().decode(encodeFrame({ id: 1, method: "a" })),
    '{"id":1,"method":"a"}\n',
  );
  const { peer } = await connect({ "thread/read": () => ({ ok: true }) });
  assertEquals(await peer.call("thread/read", {}), { ok: true });
  await peer.close();
});

Deno.test("frames survive split text and stray lines, and stop at the limit", async () => {
  const bytes = new TextEncoder().encode('noise\n\n{"a":"é"}\n{"b":2}\n');
  const split = bytes.indexOf(0xc3) + 1;
  assertEquals(
    await Array.fromAsync(
      readFrames(chunks(bytes.slice(0, split), bytes.slice(split)), live),
    ),
    [{ a: "é" }, { b: 2 }],
  );
  for (const [body, limit] of [['{"a":1', 100], ['{"a":1}\n', 4]] as const) {
    await assertRejects(() =>
      Array.fromAsync(
        readFrames(chunks(new TextEncoder().encode(body)), live, limit),
      )
    );
  }
});

Deno.test("a native refusal keeps its text out of the error message", async () => {
  const { peer } = await connect({
    "turn/start": () => {
      throw new CodexError(-32600, "private prompt text");
    },
  });
  const error = await assertRejects(
    () => peer.call("turn/start", {}),
    CodexError,
    "Codex request failed (-32600)",
  );
  assertEquals(error.detail, "private prompt text");
  assertEquals(peer.replies, 1);
  await peer.close();
});

Deno.test("an aborted call leaves the connection and other calls working", async () => {
  const held = Promise.withResolvers<unknown>();
  const { peer, server } = await connect({
    slow: () => held.promise,
    quick: () => "done",
  });
  const caller = new AbortController();
  const slow = peer.call("slow", {}, caller.signal);
  caller.abort();
  await assertRejects(() => slow, DOMException);
  assertEquals(await peer.call("quick", {}), "done");
  held.resolve("late");
  assertEquals(await peer.call("quick", {}), "done");
  assertEquals(server.child.ended, false);
  await peer.close();
});

Deno.test("server requests are answered and unknown ones refused", async () => {
  const { peer, server } = await connect();
  assertEquals(await server.child.ask("r1", "ask", {}), {
    id: "r1",
    result: { id: "r1" },
  });
  assertEquals(await server.child.ask(7, "item/tool/call", {}), {
    id: 7,
    error: { code: -32601, message: "OTK did not accept the request" },
  });
  await peer.close();
});

Deno.test("a throwing notification is reported by name and reading goes on", async () => {
  const { peer, server, notes, dropped } = await connect({ sync: () => null });
  await server.child.notify("bad", {});
  await server.child.notify("good", {});
  await peer.call("sync", {});
  assertEquals([notes, dropped], [["good"], ["bad"]]);
  await peer.close();
});

Deno.test("a dead or garbled child rejects what was waiting", async () => {
  for (const end of ["exit", "garble"]) {
    const { peer, server } = await connect({
      wait: () => new Promise(() => {}),
    });
    const waiting = peer.call("wait", {});
    if (end === "exit") await server.child.exit();
    else await server.child.raw("{broken");
    await assertRejects(() => waiting, Error, "Codex disconnected");
    await peer.done;
    await assertRejects(() => peer.call("wait", {}));
  }
});
