// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { Context, RequestsReport, StreamID } from "@otk/contract";
import { AdapterFailure } from "../acp.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import { PermissionQueue, permissionRequest } from "../permissions.ts";
import { toolUpdate } from "../protocol.ts";

function request(
  tool: Record<string, unknown>,
  tracked?: ReturnType<typeof toolUpdate>,
) {
  return permissionRequest(
    "permission",
    {
      toolCall: { toolCallId: "tool", ...tool },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    },
    123,
    tracked,
  );
}

Deno.test("Antigravity approvals show the untruncated native command and cwd", () => {
  const command = `echo ${"a".repeat(20_000)}`;
  const approval = request({
    kind: "execute",
    title: "Run run_command?",
    rawInput: { CommandLine: command, Cwd: "/workspace" },
  });
  assertEquals(approval.detail, { kind: "bash", command, cwd: "/workspace" });
  assertEquals(approval.patterns, [command]);
  assertEquals(approval.alwaysPatterns, []);
  assertEquals(approval.permissionKind, "execute");
});

Deno.test("Antigravity approvals prefer request input and fall back to the live tool", () => {
  const tracked = toolUpdate({
    toolCallId: "tool",
    title: "Run run_command?",
    rawInput: { CommandLine: "tracked", Cwd: "/tracked" },
  });
  const fallback = request({ kind: "execute" }, tracked);
  assertEquals(fallback.detail, {
    kind: "bash",
    command: "tracked",
    cwd: "/tracked",
  });
  assertEquals(fallback.patterns, ["tracked"]);
  const explicit = request({
    kind: "execute",
    rawInput: { CommandLine: "request", Cwd: "/request" },
  }, tracked);
  assertEquals(explicit.detail, {
    kind: "bash",
    command: "request",
    cwd: "/request",
  });
  assertEquals(explicit.patterns, ["request"]);
});

Deno.test("Antigravity approvals distinguish reviewable diffs from path-only tools", () => {
  const diff = {
    type: "diff",
    path: "/fixture",
    oldText: "before",
    newText: "after",
  };
  const edit = request({ kind: "edit", content: [diff] });
  assertEquals(edit.detail?.kind, "edit");
  assertEquals(edit.patterns, ["/fixture"]);
  for (
    const tool of [
      { kind: "edit", rawInput: { TargetFile: "/fixture" } },
      { kind: "read", rawInput: { AbsolutePath: "/fixture" } },
    ]
  ) {
    const pathOnly = request(tool);
    assertEquals(pathOnly.detail, { kind: "generic", summary: "/fixture" });
    assertEquals(pathOnly.patterns, ["/fixture"]);
  }
  const unknown = request({ title: "Review", rawInput: [false] });
  assertEquals(unknown.detail, { kind: "generic", summary: "Review" });
  assertEquals(unknown.patterns, []);
  assertEquals(unknown.fresh, true);
});

Deno.test("PermissionQueue stamps fresh on live asks, scopes ids, and enforces ownerSessionID on reply", async () => {
  const reports: RequestsReport[] = [];
  const stream = "stream-1" as StreamID;
  const session = ids.encode("owner");
  const other = ids.encode("other");
  const context: Context = {
    instanceID: "inst" as Context["instanceID"],
    report: {
      open: () => ({ stream }),
      close() {},
      status() {},
      sessions() {},
      transcript() {},
      requests: (input) => reports.push(structuredClone(input)),
      projects() {},
    },
    log() {},
  };
  const queue = new PermissionQueue(context, () => stream);
  const live = queue.ask(stream, session, {
    kind: "permission",
    id: "req-1",
    options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
  });
  const stale = queue.ask(stream, other, {
    kind: "permission",
    id: "req-stale",
    fresh: false,
    options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
  });
  assertEquals(reports[0].upsert?.[0].fresh, true);
  assertEquals(reports[1].upsert?.[0].fresh, false);
  assertEquals(queue.ids(session), ["req-1"]);
  assertEquals(queue.ids(other), ["req-stale"]);

  let effects = 0;
  const call = {
    signal: new AbortController().signal,
    operation: {
      intent: "permission.reply",
      beforeEffect() {
        effects++;
        return Promise.resolve();
      },
      checkpoint: () => Promise.resolve(),
      progress() {},
      wait: <T>({ until }: { until: Promise<T> }) => until,
    },
  };
  const mismatch = await assertRejects(
    () =>
      queue.reply({
        requestID: "req-1",
        ownerSessionID: other,
        optionId: "allow",
      }, call),
    AdapterFailure,
  );
  assertEquals(mismatch.code, "permission");
  assertEquals(effects, 0);
  assertEquals(queue.ids(session), ["req-1"]);

  const missing = await assertRejects(
    () =>
      queue.reply({
        requestID: "req-missing",
        ownerSessionID: session,
        optionId: "allow",
      }, call),
    AdapterFailure,
  );
  assertEquals(missing.code, "permission");

  await queue.reply({
    requestID: "req-1",
    ownerSessionID: session,
    optionId: "allow",
    note: "ignored because ACP has no note field",
  }, call);
  assertEquals(effects, 1);
  assertEquals(await live, {
    outcome: { outcome: "selected", optionId: "allow" },
  });
  assertEquals(queue.ids(session), []);
  queue.retire(other);
  assertEquals(await stale, { outcome: { outcome: "cancelled" } });
});
