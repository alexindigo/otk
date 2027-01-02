// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  ToolHostAttachmentInput,
  ToolHostCallContext,
} from "@otk/contract";
import { sameToolEndpoint, V2ClientMcpPeer } from "../client-mcp.ts";
import { opencodeV2SessionID as ids } from "../ids.ts";

class Socket extends EventTarget {
  readyState = 1;
  frames: Record<string, unknown>[] = [];
  send(text: string): void {
    this.frames.push(JSON.parse(text));
  }
  close(): void {
    this.end(1000);
  }
  end(code: number): void {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
  message(frame: unknown): void {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
  }
  request(id: number, method: string, params = {}): void {
    this.message({ jsonrpc: "2.0", id, method, params });
  }
}
const tool = {
  name: "create",
  description: "Create",
  inputSchema: { type: "object" },
  readOnlyHint: true,
};
const endpoint = {
  url: "https://native.test",
  auth: { type: "basic" as const, username: "opencode", password: "private" },
};
Deno.test("tool endpoints compare URL and effective service headers by value", () => {
  assert(sameToolEndpoint(endpoint, structuredClone(endpoint)));
  assert(sameToolEndpoint({ url: endpoint.url }, {
    url: endpoint.url,
    auth: undefined,
  }));
  assertEquals(sameToolEndpoint(undefined, endpoint), false);
  assertEquals(
    sameToolEndpoint(endpoint, { ...endpoint, url: "https://other.test" }),
    false,
  );
  assertEquals(
    sameToolEndpoint(endpoint, {
      ...endpoint,
      auth: { ...endpoint.auth, password: "changed" },
    }),
    false,
  );
  assertEquals(sameToolEndpoint(endpoint, { url: endpoint.url }), false);
});
function fixture(
  call: ToolHostAttachmentInput["call"] = () =>
    Promise.resolve({ content: [{ type: "text", text: "created" }] }),
) {
  const sockets: Socket[] = [],
    targets: { url: URL; headers: Record<string, string> }[] = [];
  const timers = new Map<number, () => void>();
  const delays: number[] = [];
  let sequence = 0;
  const peer = new V2ClientMcpPeer(
    {
      directory: "/project with space",
      serverName: "otk-ticketing",
      serverVersion: "1.0",
      instructions: "Read ticketing first",
      tools: [tool],
      call,
    },
    endpoint,
    {
      webSocketFactory(url, headers) {
        targets.push({ url, headers });
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      },
      setTimeout(fn, ms) {
        const id = ++sequence;
        timers.set(id, fn);
        delays.push(ms);
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
  );
  function retry(): void {
    const [id, fn] = timers.entries().next().value!;
    timers.delete(id);
    fn();
  }
  return { peer, sockets, targets, timers, delays, retry };
}
Deno.test("client MCP unchanged endpoint preserves open and connecting sockets and in-flight calls", async () => {
  for (const readyState of [0, 1]) {
    let signal: AbortSignal | undefined;
    const pending = Promise.withResolvers<{ content: [] }>();
    const f = fixture((_name, _args, _context, active) => {
      signal = active;
      return pending.promise;
    });
    try {
      const socket = f.sockets[0];
      socket.request(1, "tools/call", { name: "create" });
      socket.readyState = readyState;
      f.peer.reconnect({
        url: endpoint.url,
        auth: { ...endpoint.auth },
      });
      assertEquals(f.sockets.length, 1);
      assertEquals(socket.readyState, readyState);
      assertEquals(signal?.aborted, false);
      socket.readyState = 1;
      pending.resolve({ content: [] });
      await Promise.resolve();
      assertEquals(socket.frames, [{
        jsonrpc: "2.0",
        id: 1,
        result: { content: [] },
      }]);
    } finally {
      pending.resolve({ content: [] });
      f.peer.close();
    }
  }
});
Deno.test("client MCP changed URL or service headers reconnects and cancels old calls", () => {
  for (
    const next of [
      { ...endpoint, url: "https://replacement.test" },
      { ...endpoint, auth: { ...endpoint.auth, password: "changed" } },
      { ...endpoint, auth: { ...endpoint.auth, username: "changed" } },
      { ...endpoint, auth: undefined },
    ]
  ) {
    let signal: AbortSignal | undefined;
    const f = fixture((_name, _args, _context, active) => {
      signal = active;
      return Promise.resolve({ content: [] });
    });
    try {
      const socket = f.sockets[0];
      socket.request(1, "tools/call", { name: "create" });
      f.peer.reconnect(next);
      assertEquals(f.sockets.length, 2);
      assertEquals(socket.readyState, 3);
      assertEquals(signal?.aborted, true);
      assertEquals(f.targets[1].url.origin, next.url.replace("https:", "wss:"));
      assertEquals(
        f.targets[1].headers.authorization,
        next.auth
          ? `Basic ${btoa(`${next.auth.username}:${next.auth.password}`)}`
          : undefined,
      );
    } finally {
      f.peer.close();
    }
  }
});
Deno.test("client MCP unchanged endpoint reconnects closing, closed and absent sockets", () => {
  for (const readyState of [2, 3, undefined]) {
    const f = fixture();
    try {
      const socket = f.sockets[0];
      if (readyState === undefined) socket.end(1000);
      else socket.readyState = readyState;
      f.peer.reconnect(endpoint);
      assertEquals(f.sockets.length, 2);
      assertEquals(f.timers.size, 0);
      f.sockets[1].request(1, "ping");
      assertEquals(f.sockets[1].frames, [{
        jsonrpc: "2.0",
        id: 1,
        result: {},
      }]);
    } finally {
      f.peer.close();
    }
  }
});
Deno.test("client MCP answers initialize, ping and tool discovery with instructions and annotations", () => {
  const f = fixture();
  try {
    const socket = f.sockets[0];
    assertEquals(f.targets[0].url.protocol, "wss:");
    assertEquals(f.targets[0].url.pathname, "/api/experimental/client-mcp");
    assertEquals(f.targets[0].url.searchParams.get("name"), "otk-ticketing");
    assertEquals(
      f.targets[0].url.searchParams.get("location[directory]"),
      "/project with space",
    );
    assertEquals(
      f.targets[0].headers.authorization,
      `Basic ${btoa("opencode:private")}`,
    );
    socket.request(1, "initialize", { protocolVersion: "2025-11-25" });
    assertEquals(socket.frames[0], {
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-11-25",
        serverInfo: { name: "otk-ticketing", version: "1.0" },
        capabilities: { tools: { listChanged: true } },
        instructions: "Read ticketing first",
      },
    });
    socket.message({ jsonrpc: "2.0", method: "notifications/initialized" });
    socket.request(2, "ping");
    socket.request(3, "tools/list");
    assertEquals(socket.frames[1], { jsonrpc: "2.0", id: 2, result: {} });
    assertEquals(socket.frames[2], {
      jsonrpc: "2.0",
      id: 3,
      result: {
        tools: [{
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: { readOnlyHint: true },
        }],
      },
    });
    f.peer.update({
      tools: [{ ...tool, readOnlyHint: false }],
      instructions: "New instructions",
    });
    assertEquals(socket.frames[3], {
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
    });
    socket.request(4, "tools/list");
    assertEquals(
      Reflect.get(
        (socket.frames[4].result as { tools: object[] }).tools[0],
        "annotations",
      ),
      undefined,
    );
  } finally {
    f.peer.close();
  }
});
Deno.test("client MCP forwards native session attribution, default arguments and error results", async () => {
  const calls: {
    name: string;
    args: Record<string, unknown>;
    context: ToolHostCallContext;
  }[] = [];
  const f = fixture((name, args, context) => {
    calls.push({ name, args, context });
    return Promise.resolve({
      content: [{ type: "text", text: "retry" }],
      isError: true,
    });
  });
  try {
    f.sockets[0].request(1, "tools/call", {
      name: "create",
      arguments: { title: "Test" },
      _meta: { "ai.opencode/sessionID": "ses_native" },
    });
    await Promise.resolve();
    assertEquals(calls[0], {
      name: "create",
      args: { title: "Test" },
      context: {
        sessionID: ids.encode(
          "ses_native",
        ) as import("@otk/contract").SessionID,
        directory: "/project with space",
      },
    });
    assertEquals(f.sockets[0].frames[0], {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "retry" }], isError: true },
    });
    f.sockets[0].request(2, "tools/call", { name: "create" });
    await Promise.resolve();
    assertEquals(calls[1].args, {});
    assertEquals(calls[1].context.sessionID, undefined);
  } finally {
    f.peer.close();
  }
});
Deno.test("client MCP reload retries with bounded backoff and close cancels reconnects and stale responses", async () => {
  let signal: AbortSignal | undefined;
  const pending = Promise.withResolvers<{ content: [] }>();
  const f = fixture((_name, _args, _context, active) => {
    signal = active;
    return pending.promise;
  });
  const first = f.sockets[0];
  first.request(1, "tools/call", { name: "create" });
  first.end(1012);
  assert(signal?.aborted);
  assertEquals(f.timers.size, 1);
  f.retry();
  assertEquals(f.sockets.length, 2);
  pending.resolve({ content: [] });
  await Promise.resolve();
  assertEquals(first.frames, []);
  for (let i = 0; i < 10; i++) {
    f.sockets.at(-1)!.end(1012);
    f.retry();
  }
  assert(f.delays.every((delay) => delay <= 10_000));
  f.peer.reconnect({ url: "http://replacement.test" });
  assertEquals(f.targets.at(-1)!.url.origin, "ws://replacement.test");
  assertEquals(f.timers.size, 0);
  f.sockets.at(-1)!.end(1012);
  f.peer.close();
  assertEquals(f.timers.size, 0);
  f.peer.reconnect({ url: "http://ignored.test" });
  assertEquals(f.targets.at(-1)!.url.origin, "ws://replacement.test");
});
Deno.test("client MCP validates requests, ignores notifications and cancels individual calls", async () => {
  let signal: AbortSignal | undefined;
  const pending = Promise.withResolvers<{ content: [] }>();
  const f = fixture((_name, _args, _context, active) => {
    signal = active;
    return pending.promise;
  });
  try {
    const socket = f.sockets[0];
    socket.message({ jsonrpc: "2.0", method: "ping" });
    f.peer.update({ tools: [tool] });
    assertEquals(socket.frames, []);
    socket.request(1, "unknown");
    socket.request(2, "tools/call", { name: "missing" });
    assertEquals(
      socket.frames.map((frame) => (frame.error as { code: number }).code),
      [-32601, -32602],
    );
    socket.request(3, "tools/call", { name: "create" });
    socket.message({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 3 },
    });
    assert(signal?.aborted);
    pending.resolve({ content: [] });
    await Promise.resolve();
    socket.end(1000);
    assertEquals(f.timers.size, 0);
  } finally {
    f.peer.close();
  }
});
