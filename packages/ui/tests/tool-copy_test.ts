// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  createToolDetails,
  errorFeedback,
  RequestFailure,
  type ToolDetailOwner,
  type ToolDetailState,
} from "@otk/client";
import type { Message, Part, ToolCall, ToolResult } from "@otk/protocol";
import {
  copyToolOutput,
  loadToolOutput,
  toolOutputCopyText,
} from "../components/tools/copy-output.ts";
import { formatToolPaths } from "../components/tools/paths.ts";

function call(output?: string, outputContent?: ToolResult): ToolCall {
  return {
    tool: "external",
    callID: "call",
    name: "custom",
    summary: "",
    status: "completed",
    time: {},
    output,
    outputContent,
  };
}

Deno.test("formatToolPaths preserves empty, single and ordered path lists", () => {
  assertEquals(formatToolPaths([]), "");
  assertEquals(formatToolPaths(["/a.ts"]), "/a.ts");
  const paths = [
    "/project/a b.ts",
    "C:\\project\\b.ts",
    "/project/a b.ts",
  ] as const;
  assertEquals(
    formatToolPaths(paths),
    "/project/a b.ts\nC:\\project\\b.ts\n/project/a b.ts",
  );
});

Deno.test("toolOutputCopyText selects the displayed result instead of a raw preview", () => {
  const long = "x".repeat(20000);
  for (
    const [result, expected] of [
      [{ kind: "text", text: long }, long],
      [{
        kind: "file",
        text: "file body",
        startLine: 1,
        endLine: 1,
        truncated: false,
      }, "file body"],
      [{
        kind: "skill",
        text: "skill body",
        directory: "/skills",
        paths: [],
      }, "skill body"],
      [{
        kind: "paths",
        paths: ["/a.ts", "/b.ts"],
        truncated: false,
      }, "/a.ts\n/b.ts"],
      [{ kind: "blocks", blocks: [] }, "raw preview"],
      [{ kind: "matches", matches: [], truncated: false }, "raw preview"],
    ] satisfies [ToolResult, string][]
  ) {
    assertEquals(toolOutputCopyText(call("raw preview", result)), expected);
  }
  assertEquals(toolOutputCopyText(call(long)), long);
  assertEquals(toolOutputCopyText(call()), undefined);
  assertEquals(toolOutputCopyText(call("")), undefined);
});

Deno.test("empty authoritative results never fall back to raw envelopes", () => {
  for (
    const result of [
      { kind: "text", text: "" },
      {
        kind: "file",
        text: "",
        startLine: 1,
        endLine: 0,
        truncated: false,
      },
      { kind: "skill", text: "", directory: "/skills", paths: [] },
      { kind: "paths", paths: [], truncated: false },
    ] satisfies ToolResult[]
  ) {
    assertEquals(toolOutputCopyText(call("raw envelope", result)), undefined);
  }
});

function trackedOwner(owner: ToolDetailOwner) {
  let subscribers = 0;
  let readers = 0;
  return {
    owner: {
      get state() {
        return owner.state;
      },
      subscribe(listener) {
        subscribers++;
        const off = owner.subscribe(listener);
        return () => {
          subscribers--;
          off();
        };
      },
      retain() {
        readers++;
        const release = owner.retain();
        return () => {
          readers--;
          release();
        };
      },
      retry: () => owner.retry(),
    } satisfies ToolDetailOwner,
    counts: () => ({ subscribers, readers }),
  };
}

function collapsedToolFixture() {
  const part: Extract<Part, { kind: "tool" }> = {
    kind: "tool",
    id: "part",
    call: { ...call(), collapsed: true, detailBytes: 20000 },
  };
  const message: Message = {
    id: "message",
    sessionID: "session",
    role: "assistant",
    agent: "build",
    model: { provider: "provider", model: "model" },
    tokens: {
      input: 1,
      output: 1,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    cost: 0,
    interrupted: false,
    time: { created: 1, completed: 2 },
    parts: [part],
  };
  return { part, message };
}

Deno.test("collapsed copy loads on demand, coalesces fetches and releases every reader", async () => {
  const { part, message } = collapsedToolFixture();
  const loaded = Promise.withResolvers<{ part: Part }>();
  const requested = Promise.withResolvers<void>();
  let loads = 0;
  const details = createToolDetails({
    messages: () => ({ message }),
    limit: 16,
    load: (messageID, partID) => {
      assertEquals([messageID, partID], ["message", "part"]);
      loads++;
      requested.resolve();
      return loaded.promise;
    },
  });
  const tracked = trackedOwner(details.get("message", "part"));
  const copied: string[] = [];
  const copy = (text: string) => {
    copied.push(text);
    return Promise.resolve();
  };
  const target = { loadOutput: () => loadToolOutput(tracked.owner) };
  try {
    assertEquals(loads, 0);
    assertEquals(tracked.counts(), { subscribers: 0, readers: 0 });
    const first = copyToolOutput(target, copy);
    const second = copyToolOutput(target, copy);
    await requested.promise;
    assertEquals(loads, 1);
    assertEquals(copied, []);
    assertEquals(tracked.counts(), { subscribers: 2, readers: 2 });
    const text = "full output\n".repeat(2000);
    loaded.resolve({
      part: { ...part, call: call("short preview", { kind: "text", text }) },
    });
    await Promise.all([first, second]);
    assertEquals(copied, [text, text]);
    assertEquals(tracked.counts(), { subscribers: 0, readers: 0 });
    await copyToolOutput(target, copy);
    assertEquals(loads, 1);
    assertEquals(copied, [text, text, text]);
    assertEquals(tracked.counts(), { subscribers: 0, readers: 0 });
  } finally {
    details.stop();
  }
});

Deno.test("explicit collapsed copy retries a previously failed detail owner", async () => {
  const { part, message } = collapsedToolFixture();
  const text = "recovered full output\n".repeat(1000);
  let loads = 0;
  const details = createToolDetails({
    messages: () => ({ message }),
    limit: 16,
    load: () => {
      loads++;
      return loads === 1
        ? Promise.reject(
          new RequestFailure({
            code: "tool.unavailable",
            diagnosticID: "transient-detail-failure",
            retry: "new-intent",
            facts: { reason: "Temporary detail failure" },
          }),
        )
        : Promise.resolve({
          part: { ...part, call: call("preview", { kind: "text", text }) },
        });
    },
  });
  const tracked = trackedOwner(details.get("message", "part"));
  const copied: string[] = [];
  const target = { loadOutput: () => loadToolOutput(tracked.owner) };
  const copy = (text: string) => {
    copied.push(text);
    return Promise.resolve();
  };
  try {
    await assertRejects(() => copyToolOutput(target, copy), RequestFailure);
    assertEquals(loads, 1);
    assertEquals(tracked.owner.state.state, "failed");
    assertEquals(copied, []);
    assertEquals(tracked.counts(), { subscribers: 0, readers: 0 });

    await copyToolOutput(target, copy);
    assertEquals(loads, 2);
    assertEquals(tracked.owner.state.state, "ready");
    assertEquals(copied, [text]);
    assertEquals(tracked.counts(), { subscribers: 0, readers: 0 });
  } finally {
    details.stop();
  }
});

Deno.test("copy uses resident output without loading details and preserves clipboard failures", async () => {
  const copied: string[] = [];
  await copyToolOutput({
    output: "resident",
    loadOutput: () => {
      throw new Error("Resident output must not load");
    },
  }, (text) => {
    copied.push(text);
    return Promise.resolve();
  });
  assertEquals(copied, ["resident"]);
  const failure = new Error("clipboard rejected");
  assertEquals(
    await assertRejects(() =>
      copyToolOutput({ output: "resident" }, () => Promise.reject(failure))
    ),
    failure,
  );
});

Deno.test("copy refuses empty or unavailable output without clearing the clipboard", async () => {
  let copies = 0;
  for (
    const target of [
      {},
      { loadOutput: () => Promise.resolve(undefined) },
      { loadOutput: () => Promise.resolve("") },
      { output: "", loadOutput: () => Promise.resolve("not displayed") },
    ]
  ) {
    await assertRejects(
      () =>
        copyToolOutput(target, () => {
          copies++;
          return Promise.resolve();
        }),
      RequestFailure,
    );
  }
  assertEquals(copies, 0);
});

Deno.test("on-demand detail completion and failure both release synchronous subscriptions", async () => {
  const failure = errorFeedback("Details unavailable")!;
  for (
    const state of [
      {
        state: "ready",
        call: call("ready"),
        part: {
          kind: "tool",
          id: "part",
          call: call("ready"),
        },
      },
      { state: "failed", failure },
      { state: "idle" },
    ] satisfies ToolDetailState[]
  ) {
    let current: ToolDetailState = { state: "loading" };
    const listeners = new Set<(value: ToolDetailState) => void>();
    const tracked = trackedOwner({
      get state() {
        return current;
      },
      subscribe(listener) {
        listeners.add(listener);
        listener(current);
        return () => {
          listeners.delete(listener);
        };
      },
      retain() {
        current = state;
        for (const listener of listeners) listener(current);
        return () => {};
      },
      retry() {},
    });
    if (state.state === "failed") {
      await assertRejects(() => loadToolOutput(tracked.owner), RequestFailure);
    } else {
      assertEquals(
        await loadToolOutput(tracked.owner),
        state.state === "ready" ? "ready" : undefined,
      );
    }
    assertEquals(tracked.counts(), { subscribers: 0, readers: 0 });
  }
});
