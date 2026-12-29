// SPDX-License-Identifier: LGPL-3.0-only
import { fixtureToolCall } from "../../../tests/support/transcript-observation.ts";
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import {
  testPublication,
} from "../../../tests/support/transcript-publication.ts";
import {
  legacyTranscriptFixture,
  presentedMessage,
} from "./legacy-transcript-fixture.ts";
import { referenced } from "../native-source.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { mapMessage, mapTool, partID } from "../map.ts";
import {
  factsFrom,
  liveTurnSelection,
  resolveTurnSelection,
  scalarMessage,
  unansweredRunsLive,
} from "../transcript-reads.ts";
import {
  Messages,
  type NativeMessage,
  type NativeSession,
} from "../messages.ts";
import { toolImagePartID } from "../image-reads.ts";
import { MessagePrefetchCache } from "../prefetch.ts";
import { Transcript } from "../transcript.ts";
import {
  requestFailureFacts,
  requestFailureRecord,
} from "../request-failure.ts";
import type { V2Client } from "../client.ts";
import { opencodeV2SessionID as ids } from "../ids.ts";
import {
  observeTranscriptUsage,
  replayTranscript,
} from "../../../tests/support/transcript-observation.ts";
import type { MessagePolicy } from "../native-policies.ts";
import type { SessionsReport, TranscriptReport } from "@otk/contract";
type ContentOp = Parameters<
  Parameters<typeof legacyTranscriptFixture>[0]["content"]
>[1];
const id = ids.encode("ses_fixture");
const policy: MessagePolicy = {
  bridgepages: 4,
  prefetchms: 1000,
  prefetchbytes: 100000,
  coolms: 1000,
  preloadms: 1000,
  concurrency: 2,
  replayops: 128,
  replaybytes: 1048576,
  recoveryconcurrency: 2,
  recoverypending: 32,
  retryms: 100,
};
const assistant = (
  key: string,
  created = 1,
): Extract<NativeMessage, { type: "assistant" }> => ({
  type: "assistant",
  id: key,
  agent: "build",
  model: { providerID: "fake", id: "scripted" },
  content: [],
  time: { created, completed: created + 1 },
});
const user = (key: string): NativeMessage => ({
  type: "user",
  id: key,
  text: key,
  time: { created: 1 },
});
Deno.test("V2 reports native starts, append offsets and canonical ends through the injected port", async function () {
  const reports: TranscriptReport[] = [];
  const activity: SessionsReport[] = [];
  const stream = "v2-native";
  const transcript = new Transcript({
    client() {
      throw new Error("Native read not expected");
    },
    policy,
    reports: {
      stream: () => stream,
      port: {
        open: () => ({ stream }),
        close() {},
        status() {},
        sessions: (value) => activity.push(value),
        transcript: (value) => reports.push(value),
        projects() {},
        requests() {},
      },
    },
    diagnostic(error) {
      throw error;
    },
  });
  transcript.subscriptions(id, 1);
  try {
    const msg = "msg_report", part = partID(msg, "text", 0);
    const data = { sessionID: "ses_fixture", assistantMessageID: msg };
    await transcript.event({
      type: "session.step.started",
      created: 1,
      data: {
        ...data,
        agent: "build",
        model: { id: "fake", providerID: "test" },
      },
    });
    await transcript.event({
      type: "session.text.started",
      data: { ...data, ordinal: 0 },
    });
    await transcript.event({
      type: "session.text.delta",
      data: { ...data, ordinal: 0, delta: "one\n" },
    });
    await transcript.event({
      type: "session.text.delta",
      data: { ...data, ordinal: 0, delta: "tw" },
    });
    await transcript.event({
      type: "session.text.ended",
      data: { ...data, ordinal: 0, text: "one\ntwo" },
    });
    const bodyReports = reports.filter(({ changed }) => !changed);
    assertEquals(
      bodyReports.map(({ stream, session }) => [stream, session]),
      Array(5).fill([stream, id]),
    );
    assertEquals(
      reports.filter(({ changed }) => changed).map((
        { stream, session, changed },
      ) => [stream, session, changed]),
      Array(5).fill([stream, id, [msg]]),
    );
    assertEquals(activity[0].activity?.[0].reply, msg);
    assertEquals(bodyReports[0].upsert?.messages?.[0].id, msg);
    assertEquals(bodyReports[1].upsert?.parts?.[0].part.kind, "text");
    assertEquals(reports.flatMap((value) => value.append ?? []), [
      { message: msg, part, offset: 0, text: "one\n" },
      { message: msg, part, offset: 4, text: "tw" },
    ]);
    assertEquals(bodyReports[4].final, [{
      key: { message: msg, part },
      kind: "text",
      text: "one\ntwo",
    }]);
    const toolID = "tool_report";
    const uri = `media:${"c".repeat(64)}`;
    const tool = { ...data, id: toolID };
    await transcript.event({
      type: "session.tool.input.started",
      data: { ...tool, name: "read" },
    });
    await transcript.event({
      type: "session.tool.called",
      data: { ...tool, input: { path: "/result" } },
    });
    await transcript.event({
      type: "session.tool.success",
      data: {
        ...tool,
        content: [
          { type: "text", text: "before" },
          { type: "file", name: "Result", mime: "image/png", uri },
          { type: "text", text: "after" },
        ],
      },
    });
    const output = reports.flatMap(({ upsert }) => upsert?.parts ?? [])
      .findLast(({ part }) => part.kind === "tool")?.part.call?.outputContent;
    assertEquals(output?.items, [
      { kind: "text", text: "before" },
      {
        kind: "file",
        uri,
        name: "Result",
        mime: "image/png",
        picture: { messageID: msg, partID: toolImagePartID(toolID, 1) },
      },
      { kind: "text", text: "after" },
    ]);
  } finally {
    await transcript.stop();
  }
});
Deno.test("V2 report text survives a transport disconnect only for a viewed session", async function () {
  const reports: TranscriptReport[] = [];
  const stream = "v2-native" as import("@otk/contract").StreamID;
  const transcript = new Transcript({
    client() {
      throw new Error("Native read not expected");
    },
    policy,
    reports: {
      stream: () => stream,
      port: {
        open: () => ({ stream }),
        close() {},
        status() {},
        sessions() {},
        transcript: (value) => reports.push(value),
        projects() {},
        requests() {},
      },
    },
    diagnostic(error) {
      throw error;
    },
  });
  const unviewed = ids.encode("ses_unviewed");
  transcript.subscriptions(id, 1);
  try {
    const sessions = [[id, "ses_fixture"], [unviewed, "ses_unviewed"]];
    for (const [session, native] of sessions) {
      const msg = `msg_${native}`;
      const data = { sessionID: native, assistantMessageID: msg };
      await transcript.event({
        type: "session.step.started",
        created: 1,
        data: {
          ...data,
          agent: "build",
          model: { id: "fake", providerID: "test" },
        },
      });
      await transcript.event({
        type: "session.text.started",
        data: { ...data, ordinal: 0 },
      });
      await transcript.event({
        type: "session.text.delta",
        data: { ...data, ordinal: 0, delta: "one\n" },
      });
      assertEquals(reports.at(-1)?.session, session);
    }
    transcript.disconnect();
    const cut = reports.length;
    for (const native of ["ses_fixture", "ses_unviewed"]) {
      await transcript.event({
        type: "session.text.delta",
        data: {
          sessionID: native,
          assistantMessageID: `msg_${native}`,
          ordinal: 0,
          delta: "two",
        },
      });
    }
    assertEquals(reports.slice(cut).flatMap((value) => value.append ?? []), [{
      message: "msg_ses_fixture",
      part: partID("msg_ses_fixture", "text", 0),
      offset: 4,
      text: "two",
    }]);
  } finally {
    await transcript.stop();
  }
});
Deno.test("V2 interleaved tool input deltas publish arguments before called and keep them at completion", async () => {
  const updates: ContentOp[] = [];
  const transcript = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => {
      throw new Error("No persisted read for acquired live source");
    },
    policy,
    content: (_id, op) => updates.push(op),
    diagnostic(error) {
      throw error;
    },
    invalidated() {},
  });
  const message = { sessionID: "ses_fixture", assistantMessageID: "msg" };
  function call(callID: string) {
    const op = updates.findLast((op) =>
      op.op === "part.upsert" && op.part.kind === "tool" &&
      op.part.call.callID === callID
    );
    assert(op?.op === "part.upsert" && op.part.kind === "tool");
    return op.part.call;
  }
  function start(toolID: string, name: string) {
    return transcript.event({
      type: "session.tool.input.started",
      data: { ...message, id: toolID, name },
    });
  }
  function delta(toolID: string, delta: string) {
    return transcript.event({
      type: "session.tool.input.delta",
      data: { ...message, id: toolID, delta },
    });
  }

  transcript.subscriptions(id, 1);
  try {
    await transcript.event({
      type: "session.step.started",
      created: 1,
      data: {
        ...message,
        agent: "build",
        model: { id: "model", providerID: "test" },
      },
    });
    await start("task_a", "subagent");
    await start("task_b", "subagent");
    await start("shell", "shell");
    await start("write", "write");
    await start("read", "read");
    assertEquals(call("task_a").status, "pending");

    await delta("task_a", '{"agent":"junior","description":"Check');
    await delta("task_b", '{"agent":"senior","description":"Review');
    await delta("shell", '{"command":"git status');
    await delta("write", '{"filePath":"README.md","content":"Hello');
    await delta("read", '{"path":"docs/one');
    await delta("task_a", ' docs","prompt":"Inspect');
    const first = call("task_a"), second = call("task_b");
    assert(first.tool === "task" && second.tool === "task");
    assertEquals([first.status, first.agent, first.description], [
      "pending",
      "junior",
      "Check docs",
    ]);
    assertEquals([second.status, second.agent, second.description], [
      "pending",
      "senior",
      "Review",
    ]);
    const shell = call("shell"), write = call("write"), read = call("read");
    assert(
      shell.tool === "bash" && write.tool === "write" && read.tool === "read",
    );
    assertEquals([shell.command, write.path, write.content, read.path], [
      "git status",
      "README.md",
      "Hello",
      "docs/one",
    ]);

    await transcript.event({
      type: "session.tool.input.ended",
      data: {
        ...message,
        id: "task_a",
        text:
          '{"agent":"junior","description":"Check docs","prompt":"Inspect"}',
      },
    });
    assertEquals(call("task_a").status, "pending");
    await transcript.event({
      type: "session.tool.success",
      data: { ...message, id: "task_a", content: [] },
    });
    await transcript.event({
      type: "session.tool.failed",
      data: { ...message, id: "task_b", error: { message: "Unavailable" } },
    });
    const success = call("task_a"), failure = call("task_b");
    assert(success.tool === "task" && failure.tool === "task");
    assertEquals([success.status, success.agent, success.description], [
      "completed",
      "junior",
      "Check docs",
    ]);
    assertEquals([failure.status, failure.agent, failure.description], [
      "error",
      "senior",
      "Review",
    ]);
  } finally {
    await transcript.stop();
  }
});

Deno.test("V2 Source follows acquired live tool progress without a persisted message read", async () => {
  const updates: ContentOp[] = [];
  const transcript = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => {
      throw new Error("No persisted read for acquired live source");
    },
    policy,
    content: (_id, op) => updates.push(op),
    diagnostic() {},
    invalidated() {},
  });
  transcript.subscriptions(id, 1);
  try {
    await transcript.event({
      type: "session.step.started",
      created: 1,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: "msg",
        agent: "build",
        model: { id: "model", providerID: "test" },
      },
    });
    const data = {
      sessionID: "ses_fixture",
      assistantMessageID: "msg",
      id: "tool",
    };
    await transcript.event({
      type: "session.tool.input.started",
      created: 2,
      data: { ...data, name: "bash" },
    });
    await transcript.event({
      type: "session.tool.called",
      created: 3,
      data: { ...data, input: { command: "pwd" } },
    });
    const source = () => {
      const op = updates.filter((op) =>
        op.op === "part.upsert" && op.part.kind === "tool"
      ).at(-1);
      assert(op?.op === "part.upsert" && op.part.kind === "tool");
      return op.part.call.source!.ref!;
    };
    const ref = source();
    assert(
      (await transcript.source(id, ref, new AbortController().signal)).preview
        .includes('"command":"pwd"'),
    );
    await transcript.event({
      type: "session.tool.success",
      created: 4,
      data: { ...data, content: [{ type: "text", text: "exact output" }] },
    });
    assertEquals(source(), ref);
    assert(
      (await transcript.source(id, ref, new AbortController().signal)).preview
        .includes("exact output"),
    );
    await transcript.event({
      type: "session.text.started",
      created: 5,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: "msg",
        ordinal: 0,
      },
    });
    await transcript.event({
      type: "session.text.delta",
      created: 6,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: "msg",
        ordinal: 0,
        delta: "unpersisted append",
      },
    });
    const header = updates.find((op) => op.op === "message.upsert");
    assert(header?.op === "message.upsert");
    assert(
      (await transcript.source(
        id,
        header.message.source!.ref!,
        new AbortController().signal,
      )).preview.includes("unpersisted append"),
    );
    await assertRejects(() =>
      transcript.source(ids.encode("other"), ref, new AbortController().signal)
    );
  } finally {
    await transcript.stop();
  }
});
Deno.test("V2 live historical tools and snapshot checkpoints use the same interpretation", async () => {
  const updates: ContentOp[] = [];
  const transcript = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => {
      throw new Error("No native read expected");
    },
    policy,
    content: (_id, op) => updates.push(op),
    diagnostic() {},
    invalidated() {},
  });
  transcript.subscriptions(id, 1);
  try {
    await transcript.event({
      type: "session.step.started",
      created: 1,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: "msg",
        agent: "build",
        model: { id: "model", providerID: "test" },
      },
    });
    for (
      const [name, input, metadata] of [
        ["read", { filePath: "/legacy.ts", offset: 190, limit: 50 }, {}],
        ["apply_patch", {}, {
          files: [{
            filePath: "/legacy.ts",
            type: "update",
            additions: 1,
            deletions: 1,
          }],
        }],
        ["bash", { command: "pwd", workdir: "/repo" }, {}],
        ["task", { subagent_type: "junior", description: "Inspect" }, {
          sessionId: "ses_child",
        }],
      ] as const
    ) {
      const data = {
        sessionID: "ses_fixture",
        assistantMessageID: "msg",
        id: name,
      };
      await transcript.event({
        type: "session.tool.input.started",
        created: 2,
        data: { ...data, name },
      });
      await transcript.event({
        type: "session.tool.called",
        created: 3,
        data: { ...data, input },
      });
      await transcript.event({
        type: "session.tool.success",
        created: 4,
        data: { ...data, metadata, content: [{ type: "text", text: "ok" }] },
      });
      const op = updates.filter((o) =>
        o.op === "part.upsert" && o.part.kind === "tool" &&
        o.part.call.callID === name
      ).at(-1);
      assert(op?.op === "part.upsert" && op.part.kind === "tool");
      const expected = mapTool({
        type: "tool",
        id: name,
        name,
        executed: false,
        time: { created: 2, ran: 3, completed: 4 },
        state: {
          status: "completed",
          input,
          metadata: JSON.parse(JSON.stringify(metadata)),
          content: [{ type: "text", text: "ok" }],
        },
      });
      if (expected.tool === "task") {
        expected.progress = {
          state: "digesting",
          progress: { state: "pending" },
          revision: 0,
        };
      }
      // Live delivery is the loaded form: the same interpretation, with its
      // source behind the plugin reference.
      assertEquals(
        op.part.call,
        referenced(
          { kind: "tool", id: op.part.id, call: fixtureToolCall(expected) },
          op.messageID,
        ).call,
      );
    }
  } finally {
    await transcript.stop();
  }
});
Deno.test("V2 standalone context kinds stay visible without becoming real prompts", () => {
  for (const type of ["synthetic", "system", "skill"] as const) {
    const raw = {
      id: "context",
      type,
      text: "Native context text",
      time: { created: 1 },
      ...(type === "skill" ? { skill: "canary", name: "Canary" } : {}),
    } as NativeMessage;
    const mapped = mapMessage(raw, id, { order: 1 })!;
    assertEquals(mapped.role, "context");
    const part = mapped.parts[0];
    assert(part.kind === "external" && part.activity);
    assertEquals(part.name, `opencode-v2/${type}`);
    assertEquals(mapped.role === "user" && mapped.origin === undefined, false);
  }
});
Deno.test("V2 compaction carries its own lifecycle without becoming a prompt", () => {
  for (const status of ["running", "completed", "failed"] as const) {
    const raw = {
      id: "msg_compaction",
      type: "compaction",
      status,
      reason: "manual",
      summary: "summary",
      error: { type: "unknown", message: "Summary failed" },
      time: { created: 1 },
    } as NativeMessage;
    const message = mapMessage(raw, id, { order: 1 })!;
    assertEquals(message.role, "context");
    const part = message.parts[0];
    assert(part.kind === "external" && part.activity);
    assertEquals(part.activity.state?.key, status);
    const summary = part.activity.body;
    if (status === "failed") {
      assertEquals(JSON.stringify(summary).includes("Summary failed"), true);
    }
  }
});

Deno.test("V2 queued compaction is provider context and keeps its inbox owner", async () => {
  const updates: ContentOp[] = [];
  const transcript = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => {
      throw new Error("No native read expected");
    },
    policy,
    content: (_id, op) => {
      updates.push(op);
    },
    diagnostic() {},
    invalidated() {},
  });
  transcript.subscriptions(id, 1);
  try {
    await transcript.event({
      type: "session.inbox.enqueued",
      id: "evt_queue",
      created: 1,
      data: {
        sessionID: "ses_fixture",
        inboxID: "msg_queued",
        item: { type: "compaction", delivery: "queue", payload: {} },
      },
    });
    const event = updates.find((op) => op.op === "message.upsert");
    assertEquals(
      event?.op === "message.upsert" && event.message.id,
      "msg_queued",
    );
    assertEquals(
      event?.op === "message.upsert" && event.message.role,
      "context",
    );
    assertEquals(
      event?.op === "message.upsert" &&
        event.message.parts[0].kind === "external" &&
        event.message.parts[0].activity?.state?.key,
      "queued",
    );
  } finally {
    await transcript.stop();
  }
});

Deno.test("V2 successive compactions keep distinct native lifecycle owners", async () => {
  const updates: ContentOp[] = [];
  const transcript = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => {
      throw new Error("No native read expected");
    },
    policy,
    content: (_id, op) => {
      updates.push(op);
    },
    diagnostic() {},
    invalidated() {},
  });
  transcript.subscriptions(id, 1);
  try {
    for (const key of ["first", "second"]) {
      await transcript.event({
        type: "session.compaction.started",
        id: `evt_${key}`,
        created: 1,
        data: {
          sessionID: "ses_fixture",
          inputID: `msg_${key}`,
          reason: "manual",
        },
      });
      await transcript.event({
        type: "session.compaction.ended",
        id: `evt_${key}_end`,
        created: 2,
        data: { sessionID: "ses_fixture", reason: "manual", text: key },
      });
    }
    assertEquals(
      updates.flatMap((op) =>
        op.op === "message.upsert" ? [op.message.id] : []
      ),
      ["msg_first", "msg_first", "msg_second", "msg_second"],
    );
  } finally {
    await transcript.stop();
  }
});
Deno.test("re-staging the same message retires body authority for file-mode changes", async () => {
  const notices: unknown[] = [];
  const transcript = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => {
      throw new Error("No body acquisition permitted");
    },
    policy,
    content() {},
    diagnostic() {},
    invalidated: (value) => notices.push(value),
  });
  const stage = {
    type: "session.revert.staged",
    data: {
      sessionID: "ses_fixture",
      revert: { messageID: "msg_boundary", files: [] },
    },
  };
  await transcript.event(stage);
  const first = transcript.replay.version(id),
    epoch = transcript.replay.clock(id).epoch;
  await transcript.event({
    ...stage,
    data: {
      ...stage.data,
      revert: {
        messageID: "msg_boundary",
        files: [{ file: "a.ts", additions: 1, deletions: 2 }],
      },
    },
  });
  assertEquals(transcript.replay.version(id), {
    generation: first.generation,
    revision: first.revision + 1,
  });
  assert(transcript.replay.clock(id).epoch !== epoch);
  assertEquals(notices.length, 2);
  await transcript.stop();
});
Deno.test("an already-observed API revert is not invalidated again by its delayed stage event", async () => {
  const notices: unknown[] = [];
  const transcript = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => {
      throw new Error("No body acquisition permitted");
    },
    policy,
    content() {},
    diagnostic() {},
    invalidated: (value) => notices.push(value),
  });
  const revert = { messageID: "msg_boundary", files: [] };
  transcript.observe({
    id: "ses_fixture",
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
    location: { directory: "/project" },
    revert,
  });
  const version = transcript.replay.version(id),
    epoch = transcript.replay.clock(id).epoch;
  await transcript.event({
    type: "session.revert.staged",
    data: { sessionID: "ses_fixture", revert },
  });
  assertEquals(transcript.replay.version(id), version);
  assertEquals(transcript.replay.clock(id).epoch, epoch);
  assertEquals(notices.length, 1);
  await transcript.stop();
});
Deno.test("V2 content ordinal identity counts text and reasoning independently, tool calls by ID", () => {
  const raw = assistant("msg_fork_10");
  raw.content = [
    { type: "reasoning", text: "think" },
    { type: "text", text: "first" },
    {
      type: "tool",
      id: "call",
      name: "subagent",
      state: {
        status: "completed",
        input: { agent: "explore", description: "inspect" },
        metadata: { sessionID: "ses_child" },
        content: [{ type: "text", text: "found" }],
      },
      time: { created: 1, completed: 2 },
    },
    { type: "text", text: "last" },
    { type: "reasoning", text: "again" },
  ];
  const mapped = mapMessage(raw, id, { order: 10, replyTo: "prompt" })!;
  assertEquals(mapped.parts.map((p) => p.id), [
    "msg_fork_10:start",
    partID(raw.id, "reasoning", 0),
    partID(raw.id, "text", 0),
    partID(raw.id, "tool", "call"),
    partID(raw.id, "text", 1),
    partID(raw.id, "reasoning", 1),
    "msg_fork_10:finish",
  ]);
  const tool = mapped.parts[3];
  assert(tool.kind === "tool" && tool.call.tool === "task");
  assertEquals(tool.call.childSessionID, ids.encode("ses_child"));
  assert(mapped.role === "assistant");
  assertEquals(mapped.cost, null);
  assertEquals(mapped.tokens.input, null);
});
Deno.test("V2 all native message kinds are context or controls, never fake real prompts", () => {
  const rows: NativeMessage[] = [user("msg_user"), {
    id: "msg_synthetic",
    type: "synthetic",
    text: "context",
    time: { created: 1 },
  }, {
    id: "msg_system",
    type: "system",
    text: "instructions",
    time: { created: 1 },
  }, {
    id: "msg_skill",
    type: "skill",
    skill: "skill_fixture",
    name: "fixture",
    text: "body",
    time: { created: 1 },
  }, {
    id: "msg_shell",
    type: "shell",
    shellID: "sh_fixture",
    command: "pwd",
    status: "exited",
    exit: 0,
    output: { output: "/project", cursor: 8, size: 8, truncated: false },
    time: { created: 1, completed: 2 },
  }, {
    id: "msg_compact",
    type: "compaction",
    status: "completed",
    reason: "manual",
    summary: "summary",
    time: { created: 1 },
  }, {
    id: "msg_agent",
    type: "agent-switched",
    agent: "plan",
    time: { created: 1 },
  }, {
    id: "msg_model",
    type: "model-switched",
    model: { providerID: "fake", id: "second" },
    time: { created: 1 },
  }, {
    id: "msg_location",
    type: "location-switched",
    location: { directory: "/other" },
    time: { created: 1 },
  }, {
    id: "msg_idle",
    type: "idle",
    outcome: "succeeded",
    time: { created: 1 },
  }, assistant("msg_assistant")];
  const mapped = rows.flatMap((r, i) => {
    const m = mapMessage(r, id, { order: i });
    return m ? [presentedMessage(m)] : [];
  });
  assertEquals(mapped.length, rows.length);
  const projection = replayTranscript([]);
  projection.reset(mapped);
  projection.busy(true);
  assertEquals([...projection.state.queuedIDs], []);
  assertEquals(
    mapped.filter((m) => m.role === "user" && m.origin === undefined).map((m) =>
      m.id
    ),
    ["msg_user"],
  );
});
Deno.test("V2 real-user anchors and selection follow seq, not copied clocks or fork IDs", () => {
  const planAssistant = (key: string) => ({
    ...assistant(key),
    agent: "plan",
  });
  const rows = [
    {
      type: "agent-switched",
      id: "msg_fork_2",
      agent: "plan",
      time: { created: 1 },
    } as NativeMessage,
    user("msg_fork_9"),
    planAssistant("msg_fork_10"),
    {
      type: "synthetic",
      id: "msg_fork_11",
      text: "generated",
      time: { created: 1 },
    } as NativeMessage,
    planAssistant("msg_fork_12"),
    user("msg_fork_13"),
    planAssistant("msg_fork_14"),
  ];
  const facts = factsFrom(
    rows.map((r, i) => scalarMessage(r, i)),
    rows.map((r) => r.id),
  );
  assertEquals(facts.contexts.msg_fork_12.replyTo, "msg_fork_9");
  assertEquals(facts.contexts.msg_fork_14.replyTo, "msg_fork_13");
  assertEquals(facts.metadata.prompt?.agent, "plan");
  const projection = replayTranscript([]);
  projection.reset(
    [...rows].reverse().flatMap((r) => {
      const m = mapMessage(r, id, facts.contexts[r.id]);
      return m ? [presentedMessage(m)] : [];
    }),
  );
  assertEquals(projection.state.messageIDs, [
    "msg_fork_2",
    "msg_fork_9",
    "msg_fork_10",
    "msg_fork_11",
    "msg_fork_12",
    "msg_fork_13",
    "msg_fork_14",
  ]);
});
Deno.test("resolveTurnSelection prefers actual following assistant turn and falls back to prior switch", () => {
  const switched = {
    agent: "plan",
    model: { providerID: "google", id: "gemini-4-neon", variant: "high" },
  };
  const following = {
    agent: "build",
    model: { providerID: "openrouter", id: "~google/gemini-neon-latest" },
  };
  assertEquals(resolveTurnSelection(switched, following), following);
  assertEquals(resolveTurnSelection(switched, undefined), switched);
  assertEquals(resolveTurnSelection(switched, { agent: "build" }), {
    agent: "build",
    model: switched.model,
  });
});

Deno.test("V2 fallback factsFrom prefers actual assistant turn model/agent over older switch rows", () => {
  const rows: NativeMessage[] = [
    {
      type: "agent-switched",
      id: "msg_sw_agent",
      agent: "plan",
      time: { created: 1 },
    },
    {
      type: "model-switched",
      id: "msg_sw_model",
      model: { providerID: "google", id: "gemini-4-neon", variant: "high" },
      time: { created: 2 },
    },
    user("msg_user_actual"),
    {
      ...assistant("msg_asst_actual", 3),
      agent: "build",
      model: {
        providerID: "openrouter",
        id: "~google/gemini-neon-latest",
      },
    },
  ];
  const facts = factsFrom(
    rows.map((r, i) => scalarMessage(r, i)),
    ["msg_user_actual", "msg_asst_actual"],
  );
  assertEquals(facts.contexts.msg_user_actual.agent, "build");
  assertEquals(facts.contexts.msg_user_actual.model, {
    providerID: "openrouter",
    id: "~google/gemini-neon-latest",
    variant: undefined,
  });
  assertEquals(facts.metadata.prompt, {
    id: "msg_user_actual",
    agent: "build",
    model: {
      provider: "openrouter",
      model: "~google/gemini-neon-latest",
    },
    variant: undefined,
  });

  // Switch after the assistant turn updates metadata.prompt, not the completed turn context.
  const withPostSwitch: NativeMessage[] = [
    ...rows,
    {
      type: "model-switched",
      id: "msg_sw_post",
      model: { providerID: "anthropic", id: "claude-4", variant: "low" },
      time: { created: 4 },
    },
  ];
  const afterSwitch = factsFrom(
    withPostSwitch.map((r, i) => scalarMessage(r, i)),
    ["msg_user_actual"],
  );
  assertEquals(afterSwitch.contexts.msg_user_actual.model, {
    providerID: "openrouter",
    id: "~google/gemini-neon-latest",
    variant: undefined,
  });
  assertEquals(afterSwitch.metadata.prompt, {
    id: "msg_user_actual",
    agent: "build",
    model: { provider: "anthropic", model: "claude-4" },
    variant: "low",
  });

  // Pending user turn without an assistant falls back to the latest prior switch.
  const withPending: NativeMessage[] = [
    ...withPostSwitch,
    user("msg_user_pending"),
  ];
  const pending = factsFrom(
    withPending.map((r, i) => scalarMessage(r, i)),
    ["msg_user_pending"],
  );
  assertEquals(pending.contexts.msg_user_pending.agent, "plan");
  assertEquals(pending.contexts.msg_user_pending.model, {
    providerID: "anthropic",
    id: "claude-4",
    variant: "low",
  });
});
Deno.test("V2 cursor native reader omits order on continuation and bounds every request", async () => {
  const requests: unknown[] = [];
  const api = {
    message: {
      list: (input: unknown) => {
        requests.push(input);
        return Promise.resolve({
          data: [user("msg_user")],
          cursor: { next: "opaque" },
        });
      },
    },
  };
  const client = {
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const reader = new Messages(() => client);
  await reader.page(id, 1);
  await reader.page(id, 1, "opaque");
  assertEquals(requests, [
    { sessionID: "ses_fixture", limit: 1, order: "desc" },
    { sessionID: "ses_fixture", limit: 1, cursor: "opaque" },
  ]);
  await assertRejects(() => reader.page(id, 0), RangeError);
});
Deno.test("V2 cache charges complete UTF8 key and payload, uses insertion TTL and aggregate FIFO", () => {
  let now = 0;
  const cache = new MessagePrefetchCache({
      prefetchms: 10,
      prefetchbytes: 1000,
    }, () => now),
    value = {
      page: { items: [], next: "next" },
      facts: {
        source: "api" as const,
        contexts: {},
        metadata: { boundaries: [] },
      },
    };
  cache.put(id, "key", value);
  const expected = new TextEncoder().encode(JSON.stringify(value)).length +
    new TextEncoder().encode(JSON.stringify([id, "key"])).length;
  assertEquals(cache.bytes, expected);
  assertEquals(cache.get("key"), value);
  now = 10;
  assertEquals(cache.get("key"), undefined);
  assertEquals(cache.bytes, 0);
  cache.put(id, "x".repeat(1000), value);
  assertEquals(cache.bytes, 0);
});
Deno.test("V2 live terminal text replaces deltas, preserving stable part identity", async () => {
  const ops: ContentOp[] = [],
    t = legacyTranscriptFixture({
      publication: testPublication(),
      client: () => {
        throw new Error("no native read expected");
      },
      policy,
      content: (_id, op) => ops.push(op),
      invalidated: () => {},
      diagnostic: () => {},
    });
  t.subscriptions(id, 1);
  await t.event({
    type: "session.step.started",
    created: 1,
    durable: { seq: 1 },
    data: {
      sessionID: "ses_fixture",
      assistantMessageID: "msg_live",
      agent: "build",
      model: { providerID: "fake", id: "scripted" },
      started: 1,
    },
  });
  await t.event({
    type: "session.reasoning.started",
    data: {
      sessionID: "ses_fixture",
      assistantMessageID: "msg_live",
      ordinal: 0,
    },
  });
  await t.event({
    type: "session.text.started",
    data: {
      sessionID: "ses_fixture",
      assistantMessageID: "msg_live",
      ordinal: 0,
    },
  });
  await t.event({
    type: "session.text.delta",
    data: {
      sessionID: "ses_fixture",
      assistantMessageID: "msg_live",
      ordinal: 0,
      delta: "hello",
    },
  });
  await t.event({
    type: "session.text.ended",
    data: {
      sessionID: "ses_fixture",
      assistantMessageID: "msg_live",
      ordinal: 0,
      text: "hello world",
    },
  });
  const last = ops.at(-1);
  assert(last?.op === "part.upsert" && last.part.kind === "text");
  assertEquals(JSON.stringify(last.part.blocks).includes("hello world"), true);
  assertEquals(JSON.stringify(last.part.blocks).includes("hellohello"), false);
  assertEquals(last.part.id, partID("msg_live", "text", 0));
  await t.stop();
});
for (const kind of ["text", "reasoning"] as const) {
  Deno.test(`V2 acquired ${kind} checkpoint cannot consume the live start that owns append source`, async () => {
    const raw = assistant("msg_checkpoint", 3);
    delete raw.time.completed;
    raw.content = kind === "text"
      ? [{ type: "text", text: "" }]
      : [{ type: "reasoning", text: "", time: { created: 3 } }];
    const projection = replayTranscript([]);
    const api = {
      session: {
        inbox: { list: () => Promise.resolve([]) },
        get: () =>
          Promise.resolve({
            id: "ses_fixture",
            projectID: "project",
            location: { directory: "/project" },
            time: { created: 1, updated: 3 },
          }),
      },
      message: { list: () => Promise.resolve({ data: [raw], cursor: {} }) },
    };
    const client = {
      service: { version: "2.2.6" },
      read: <T>(run: (api: unknown) => Promise<T>) => run(api),
    } as unknown as V2Client;
    const t = legacyTranscriptFixture({
      publication: testPublication(),
      client: () => client,
      policy,
      facts: () =>
        Promise.resolve(factsFrom([scalarMessage(raw, 1)], [raw.id])),
      content: (_id, op) => projection.apply(op),
      invalidated() {},
      diagnostic() {},
    });
    t.subscriptions(id, 1);
    try {
      projection.reset((await t.page(id)).items);
      await t.event({
        type: "session.step.started",
        created: 3,
        data: {
          sessionID: "ses_fixture",
          assistantMessageID: raw.id,
          agent: "build",
          model: { providerID: "fake", id: "scripted" },
          started: 3,
        },
      });
      const data = {
        sessionID: "ses_fixture",
        assistantMessageID: raw.id,
        ordinal: 0,
      };
      await t.event({ type: `session.${kind}.started`, created: 4, data });
      await t.event({
        type: `session.${kind}.delta`,
        created: 5,
        data: { ...data, delta: "Visible before terminal\n" },
      });
      // A duplicate native start must not reset the already-owned append source.
      await t.event({ type: `session.${kind}.started`, created: 4, data });
      t.publication.checkpoint(id);
      assert(
        JSON.stringify(projection.messages()).includes(
          "Visible before terminal",
        ),
      );
      assertEquals(t.recovery.snapshot(id), []);
    } finally {
      await t.stop();
    }
  });
}
Deno.test("V2 helper hold snapshots the held session once and its release aborts the read", async () => {
  let lists = 0;
  const gate = Promise.withResolvers<void>();
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () =>
        Promise.resolve({
          id: "ses_fixture",
          projectID: "project",
          location: { directory: "/project" },
          time: { created: 1, updated: 3 },
        }),
    },
    message: {
      list: async () => {
        lists++;
        await gate.promise;
        return { data: [], cursor: {} };
      },
    },
  };
  const client = {
    service: { version: "2.2.6" },
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const reports: TranscriptReport[] = [];
  const snapshot = Promise.withResolvers<void>();
  const stream = "v2-native" as import("@otk/contract").StreamID;
  const t = new Transcript({
    client: () => client,
    policy,
    facts: () => Promise.resolve(factsFrom([], [])),
    reports: {
      stream: () => stream,
      port: {
        open: () => ({ stream }),
        close() {},
        status() {},
        sessions() {},
        transcript: (value) => {
          reports.push(value);
          if (value.snapshot) snapshot.resolve();
        },
        projects() {},
        requests() {},
      },
    },
    diagnostic(error) {
      throw error;
    },
  });
  try {
    t.hold(id, true);
    assertEquals(lists, 0);
    t.subscriptions(id, 1);
    t.hold(id, true);
    t.hold(id, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(lists, 1);
    t.subscriptions(id, 0);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(reports.filter((value) => value.snapshot), []);

    t.subscriptions(id, 1);
    t.hold(id, true);
    await snapshot.promise;
    assertEquals(lists, 2);
    assertEquals(
      reports.filter((value) => value.snapshot).map((value) => value.session),
      [id],
    );
    t.hold(id, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(lists, 2);
  } finally {
    await t.stop();
  }
});
Deno.test("V2 page acquisition observes a failed recovery without retrying or hiding its failure", async () => {
  let reads = 0;
  const failed = Promise.withResolvers<void>();
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () =>
        Promise.resolve({
          id: "ses_fixture",
          projectID: "project",
          location: { directory: "/project" },
          time: { created: 1, updated: 3 },
        }),
      message: {
        get: () => {
          reads++;
          return Promise.reject(new Error("Unavailable checkpoint"));
        },
      },
    },
    message: {
      list: () => Promise.resolve({ data: [], cursor: {} }),
    },
  };
  const client = {
    service: { version: "2.2.6" },
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy,
    facts: () => Promise.resolve(factsFrom([], [])),
    content: (_id, op) => {
      if (op.op === "stream.recovery" && op.state === "unavailable") {
        failed.resolve();
      }
    },
    invalidated() {},
    diagnostic() {},
  });
  t.subscriptions(id, 1);
  try {
    t.recovery.touch(id, "msg_missing", "text");
    await failed.promise;
    const page = await t.page(id);
    assertEquals(reads, 1);
    assertEquals(page.recovering[0].state, "unavailable");
    await t.page(id);
    assertEquals(reads, 1);
    t.recovery.retry(id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(reads, 2);
  } finally {
    await t.stop();
  }
});
Deno.test("V2 retry reopens the same message only with explicit new-start authority", async () => {
  const { projection, ledger, content } = observeTranscriptUsage(id);
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => {
      throw new Error("no reads expected");
    },
    policy,
    content,
    invalidated: () => {},
    diagnostic: () => {},
  });
  t.subscriptions(id, 1);
  const start = (created: number) =>
    t.event({
      type: "session.step.started",
      created,
      durable: { seq: 1 },
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: "msg_retry",
        agent: "build",
        model: { providerID: "fake", id: "scripted" },
        started: created,
      },
    });
  try {
    await start(1);
    await t.event({
      type: "session.step.failed",
      created: 2,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: "msg_retry",
        error: { type: "unknown", message: "retry me" },
      },
    });
    assertEquals(Reflect.get(projection.messages()[0].time, "completed"), 2);
    await start(1);
    assertEquals(Reflect.get(projection.messages()[0].time, "completed"), 2);
    await start(3);
    assertEquals(
      Reflect.get(projection.messages()[0].time, "completed"),
      undefined,
    );
    assertEquals(ledger.detail("msg_retry").calls[0].completed, false);
    assertEquals(
      projection.messages()[0].parts.some((p) =>
        p.kind === "step" && p.phase === "finish"
      ),
      false,
    );
  } finally {
    await t.stop();
  }
});
Deno.test("V2 unknown native content stays bounded and cannot become a prompt anchor", () => {
  const raw = assistant("msg_future");
  raw.content = [
    {
      type: "future",
      secret: "x".repeat(20000),
    } as unknown as typeof raw.content[number],
  ];
  const message = mapMessage(raw, id, { order: 1 })!;
  const external = message.parts.find((p) => p.kind === "external");
  assert(external?.kind === "external");
  assert(typeof external.data === "string" && external.data.length <= 16384);
  const future = mapMessage(
    {
      id: "msg_future_kind",
      type: "future",
      time: { created: 1 },
      value: "x".repeat(20000),
    } as unknown as NativeMessage,
    id,
    { order: 2 },
  )!;
  assertEquals(future.role, "context");
  assert(future.source?.truncated);
  assertEquals(future.source?.preview?.length, 16384);
  assertEquals(replayTranscript([]).state.queuedIDs.size, 0);
});
Deno.test("V2 untested cutoff scan uses bounded ordinary pages and preserves exact continuation", async () => {
  const requests: Record<string, unknown>[] = [],
    rows = Array.from({ length: 20 }, (_, i) => user(`msg_${i}`));
  const api = {
    message: {
      list: (input: Record<string, unknown>) => {
        requests.push(input);
        return Promise.resolve(
          input.cursor
            ? {
              data: rows.slice(0, 10).reverse(),
              cursor: { next: "exact-older" },
            }
            : {
              data: rows.slice(10).reverse(),
              cursor: { next: "exact-boundary" },
            },
        );
      },
    },
  };
  const reader = new Messages(
    () => ({
      read: <T>(run: (value: unknown) => Promise<T>) => run(api),
    } as unknown as V2Client),
  );
  const page = await reader.before(id, "msg_5", new AbortController().signal);
  assertEquals(page.items.map((r) => r.id), [
    "msg_0",
    "msg_1",
    "msg_2",
    "msg_3",
    "msg_4",
  ]);
  assertEquals(page.next, "exact-older");
  assertEquals(requests, [{
    sessionID: "ses_fixture",
    limit: 10,
    order: "desc",
  }, { sessionID: "ses_fixture", limit: 10, cursor: "exact-boundary" }]);
});
function boundaryFixture() {
  const raw = user("msg_boundary"), updates: ContentOp[] = [];
  const entered = Promise.withResolvers<AbortSignal>(),
    resume = Promise.withResolvers<void>();
  const reads = { headers: 0 };
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      message: { get: () => Promise.resolve(raw) },
      get: () => {
        reads.headers++;
        return Promise.resolve({
          id: "ses_fixture",
          projectID: "project",
          location: { directory: "/project" },
          time: { created: 1, updated: 2 },
        });
      },
    },
    message: { list: () => Promise.resolve({ data: [raw], cursor: {} }) },
  };
  const client = {
    service: { version: "2.2.6" },
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy,
    facts: async (_input, signal) => {
      entered.resolve(signal);
      await resume.promise;
      signal.throwIfAborted();
      return factsFrom([scalarMessage(raw, 1)], [raw.id]);
    },
    content: (_id, op) => updates.push(op),
    diagnostic() {},
    invalidated() {},
  });
  t.subscriptions(id, 1);
  return { t, raw, updates, entered, resume, reads };
}

for (const resubscribe of [false, true]) {
  Deno.test(`V2 page crosses last unsubscribe (resubscribed: ${resubscribe})`, async () => {
    const { t, raw, entered, resume, reads } = boundaryFixture();
    const page = t.page(id);
    void page.catch(() => {});
    try {
      const signal = await entered.promise;
      t.subscriptions(id, 0);
      if (resubscribe) t.subscriptions(id, 1);
      assertEquals(signal.aborted, false);
      resume.resolve();
      const first = await page;
      assertEquals(first.items.map(({ id }) => id), [raw.id]);
      if (!resubscribe) t.subscriptions(id, 1);
      const next = await t.page(id);
      assertEquals(next.clock.epoch === first.clock.epoch, resubscribe);
      assertEquals(reads.headers, resubscribe ? 1 : 2);
    } finally {
      resume.resolve();
      await page.catch(() => {});
      await t.stop();
    }
  });
}

for (const fence of ["invalidate", "disconnect", "stop"] as const) {
  Deno.test(`V2 ${fence} still cancels a page across last unsubscribe`, async () => {
    const { t, entered, resume } = boundaryFixture();
    const page = t.page(id);
    void page.catch(() => {});
    let stopping: Promise<void> | undefined;
    try {
      const signal = await entered.promise;
      t.subscriptions(id, 0);
      assertEquals(signal.aborted, false);
      if (fence === "invalidate") t.invalidate(id);
      else if (fence === "disconnect") t.disconnect();
      else stopping = t.stop();
      resume.resolve();
      await assertRejects(() => page, DOMException);
    } finally {
      resume.resolve();
      await page.catch(() => {});
      await (stopping ?? t.stop());
    }
  });
}

for (const fail of [false, true]) {
  Deno.test(`V2 inbox delivery owns its projection across last unsubscribe (native error: ${fail})`, async () => {
    const { t, raw, updates, entered, resume } = boundaryFixture();
    const delivery = t.event({
      type: "session.inbox.delivered",
      data: { sessionID: "ses_fixture", inboxID: raw.id },
    });
    void delivery.catch(() => {});
    const unavailable = new Error("Native delivery facts unavailable");
    try {
      const signal = await entered.promise;
      t.subscriptions(id, 0);
      assertEquals(signal.aborted, false);
      if (fail) {
        resume.reject(unavailable);
        assert(await delivery.catch((error) => error) === unavailable);
      } else {
        t.subscriptions(id, 1);
        resume.resolve();
        await delivery;
        assertEquals(
          updates.flatMap((op) =>
            op.op === "message.upsert" ? [op.message.id] : []
          ),
          [raw.id],
        );
      }
    } finally {
      resume.resolve();
      await delivery.catch(() => {});
      await t.stop();
    }
  });
}

Deno.test("V2 unsubscribe cancels and joins an in-flight reconnect body backfill", async () => {
  const entered = Promise.withResolvers<AbortSignal>(),
    outer = new AbortController();
  const client = {
    service: { version: "2.2.6" },
    read: <T>(run: (api: unknown) => Promise<T>) =>
      run({
        session: {
          get: (_input: unknown, options: { signal: AbortSignal }) => {
            entered.resolve(options.signal);
            return new Promise((_resolve, reject) =>
              options.signal.addEventListener("abort", () =>
                reject(options.signal.reason), { once: true })
            );
          },
        },
      }),
  } as unknown as V2Client;
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy,
    content: () => {},
    invalidated: () => {},
    diagnostic: () => {},
  });
  t.subscriptions(id, 1);
  await t.event({
    type: "session.step.started",
    created: 1,
    data: {
      sessionID: "ses_fixture",
      assistantMessageID: "msg_unsubscribe",
      agent: "build",
      model: { providerID: "fake", id: "scripted" },
      started: 1,
    },
  });
  const commit = t.resync(client, outer.signal), running = commit();
  void running.catch(() => {});
  try {
    const signal = await entered.promise;
    t.subscriptions(id, 0);
    assertEquals(signal.aborted, true);
    await running;
  } finally {
    outer.abort();
    await running.catch(() => {});
    await t.stop();
  }
});
Deno.test("V2 stale completed page cannot retire a newer retry or restore its finish marker", async () => {
  const raw = assistant("msg_retry_snapshot", 1),
    projection = replayTranscript([]),
    gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  let block = false;
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () =>
        Promise.resolve({
          id: "ses_fixture",
          projectID: "project",
          location: { directory: "/project" },
          time: { created: 1, updated: 3 },
        }),
    },
    message: { list: () => Promise.resolve({ data: [raw], cursor: {} }) },
  };
  const client = {
    service: { version: "2.2.6" },
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy,
    facts: async () => {
      if (block) {
        entered.resolve();
        await gate.promise;
      }
      return factsFrom([scalarMessage(raw, 1)], [raw.id]);
    },
    content: (_id, op) => projection.apply(op),
    invalidated: () => {},
    diagnostic: () => {},
  });
  t.subscriptions(id, 1);
  try {
    projection.reset((await t.page(id)).items);
    block = true;
    const reading = t.page(id);
    await entered.promise;
    await t.event({
      type: "session.step.started",
      created: 3,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: raw.id,
        agent: "build",
        model: { providerID: "fake", id: "scripted" },
        started: 3,
      },
    });
    gate.resolve();
    const page = await reading;
    assertEquals(
      page.items[0].parts.some((p) =>
        p.kind === "step" && p.phase === "finish"
      ),
      false,
    );
    projection.reset(page.items);
    for (const { event } of page.catchup) projection.apply(event);
    assertEquals(
      projection.messages()[0].parts.some((p) =>
        p.kind === "step" && p.phase === "finish"
      ),
      false,
    );
    await t.event({
      type: "session.step.failed",
      created: 2,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: raw.id,
        error: { type: "unknown", message: "old attempt" },
      },
    });
    await t.event({
      type: "session.text.started",
      created: 4,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: raw.id,
        ordinal: 0,
      },
    });
    await t.event({
      type: "session.text.delta",
      created: 4,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: raw.id,
        ordinal: 0,
        delta: "new attempt\n",
      },
    });
    const deadline = performance.now() + 1000;
    while (
      !JSON.stringify(projection.messages()).includes("new attempt") &&
      performance.now() < deadline
    ) await new Promise((resolve) => setTimeout(resolve, 5));
    assert(
      JSON.stringify(projection.messages()).includes("new attempt"),
      JSON.stringify(projection.messages()),
    );
  } finally {
    gate.resolve();
    await t.stop();
  }
});

Deno.test("V2 rename during revert preview cannot cache an obsolete presentation", async () => {
  const gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  const rows = Array.from(
    { length: 15 },
    (_, i) => user(`msg_${String(i).padStart(2, "0")}`),
  );
  const raw = {
    id: "ses_fixture",
    title: "Draft",
    projectID: "p",
    location: { directory: "/project" },
    time: { created: 1, updated: 30 },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    revert: { messageID: "msg_14", files: [] },
  };
  let paused = false;
  const api = {
    session: {
      get: () => Promise.resolve(raw),
      inbox: {
        list: () =>
          Promise.reject(
            new OperationFailure(
              "unavailable",
              "native.unavailable",
              undefined,
              { status: 404 },
            ),
          ),
      },
    },
    message: {
      list: async (input: { limit: number; cursor?: string }) => {
        if (input.limit === 200 && !paused) {
          paused = true;
          entered.resolve();
          await gate.promise;
        }
        const before = input.cursor
          ? JSON.parse(
            atob(input.cursor.replaceAll("-", "+").replaceAll("_", "/")),
          ).id
          : undefined;
        const data = rows.filter((row) => !before || row.id < before)
          .reverse().slice(0, input.limit);
        return {
          data,
          cursor: data.length === input.limit
            ? { next: btoa(JSON.stringify({ id: data.at(-1)!.id })) }
            : {},
        };
      },
    },
  };
  const client = {
    service: { version: "2.2.6" },
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
    signal: new AbortController().signal,
  } as unknown as V2Client;
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy: { ...policy, prefetchbytes: 0 },
    facts: (input) =>
      Promise.resolve(
        factsFrom(
          rows.map((row, i) => scalarMessage(row, i + 1)),
          input.messages,
          input.cutoff,
        ),
      ),
    content() {},
    invalidated() {},
    diagnostic() {},
  });
  try {
    const reading = t.page(id);
    await entered.promise;
    t.observe({ ...raw, title: "Final" });
    gate.resolve();
    const first = await reading;
    assertEquals(first.session.title, "Final");
    assertEquals(first.session.notices?.[0].facts?.target?.label, "Final");
    assert(first.older);
    const older = await t.page(id, first.older);
    assertEquals(older.session.title, "Final");
    assertEquals(older.session.notices?.[0].facts?.target?.label, "Final");
  } finally {
    gate.resolve();
    await t.stop();
  }
});

for (const failure of ["none", "hidden", "retained"] as const) {
  Deno.test(`V2 retained archive pages include hidden native and request rows without changing live authority: ${failure}`, async () => {
    const rows: NativeMessage[] = Array.from(
      { length: 21 },
      (_, i) => ({
        ...user(`msg_${String(i).padStart(2, "0")}`),
        time: { created: i + 1 },
      }),
    );
    const nativeError = {
      type: "APIError",
      message: "Hidden provider limit",
      status: 403,
    };
    if (failure !== "none") {
      rows[20] = {
        id: "msg_20",
        type: "idle",
        outcome: "failed",
        error: nativeError,
        time: { created: 21 },
      } as NativeMessage;
    }
    const reads: { limit: number; cursor?: string }[] = [],
      updates: ContentOp[] = [];
    const api = {
      session: {
        inbox: { list: () => Promise.resolve([]) },
        get: () =>
          Promise.resolve({
            id: "ses_fixture",
            projectID: "p",
            location: { directory: "/project" },
            time: { created: 1, updated: 30 },
            revert: { messageID: "msg_10", files: [] },
          }),
      },
      message: {
        list: (input: { limit: number; cursor?: string }) => {
          reads.push(input);
          const before = input.cursor
            ? JSON.parse(
              atob(input.cursor.replaceAll("-", "+").replaceAll("_", "/")),
            ).id
            : undefined;
          const candidates = rows.filter((r) => !before || r.id < before)
            .reverse();
          const data = candidates.slice(0, input.limit);
          const next = data.length === input.limit
            ? btoa(JSON.stringify({ id: data.at(-1)!.id }))
            : undefined;
          return Promise.resolve({ data, cursor: { next } });
        },
      },
    };
    const client = {
      service: { version: "2.2.6" },
      failureFacts: requestFailureFacts,
      read: <T>(run: (api: unknown) => Promise<T>) => run(api),
    } as unknown as V2Client;
    const t = legacyTranscriptFixture({
      publication: testPublication(),
      client: () => client,
      policy: { ...policy, prefetchbytes: 0 },
      facts: (input) =>
        Promise.resolve({
          ...factsFrom(
            rows.map((r, i) => scalarMessage(r, i + 1)),
            input.messages,
            input.cutoff,
          ),
          source: "sql",
        }),
      content: (_id, op) => updates.push(op),
      diagnostic() {},
      invalidated() {},
    });
    try {
      t.subscriptions(id, 1);
      const failureKey = "failure:execution:evt_20";
      if (failure === "retained") {
        await t.requests.put({
          id: failureKey,
          sessionID: id,
          position: { after: 20, rank: 1, basis: "stream" },
          outcome: requestFailureRecord(
            id,
            {
              code: "native.execution",
              retry: "none",
              diagnosticID: "execution:evt_20",
              facts: {
                ...requestFailureFacts(nativeError),
                actionLabel: "Running session",
                outcome: "rejected",
              },
            },
            21,
            "msg_19",
          ),
        });
      }
      await t.requests.put({
        id: "hidden",
        sessionID: id,
        position: { after: 19, rank: 1, basis: "stream" },
        outcome: {
          id: "request:hidden",
          sessionID: id,
          role: "user",
          time: { created: 20 },
          parts: [],
        },
      });
      const live = await t.page(id);
      assert(live.items.every((m) => m.id < "msg_10"));
      reads.length = 0;
      const start = t.replay.clock(id), events = updates.length;
      const retainedBefore = await t.requests.page(id, undefined, 100);
      let page = await t.snapshot(id);
      const signal = new AbortController().signal;
      const typed = await t.readSnapshotFacts(id, undefined, undefined, signal);
      assertEquals(
        typed.items.map((item) => item.id),
        page.items.map((item) => item.id),
      );
      assert(typed.older);
      assert(
        !("clock" in typed) && !("version" in typed) && !("revisions" in typed),
      );
      const continuation = page.older!;
      const saved = [...page.items];
      while (page.older) {
        page = await t.snapshot(id, page.older);
        saved.push(...page.items);
      }
      assertEquals(new Set(saved.map((m) => m.id)).size, 22);
      assert(
        saved.some((m) =>
          m.id ===
            (failure === "none" ? "msg_20" : "request:failure:execution:evt_20")
        ),
      );
      if (failure !== "none") {
        const failures = saved.filter((m) =>
          m.parts.some((p) =>
            p.kind === "external" &&
            (p.failure || p.activity?.title === "Execution failed")
          )
        );
        assertEquals(
          failures.length,
          1,
          "Archive uses the same single normalized failure as the live transcript",
        );
        assert(JSON.stringify(failures[0]).includes("Hidden provider limit"));
        assert(failures[0].role === "context");
        assertEquals(failures[0].replyTo, "msg_19");
      }
      assert(saved.some((m) => m.id === "request:hidden"));
      assert(
        reads.every((r) => r.limit === 10),
        "Archive must not trigger an unbounded preview or global prompt scan",
      );
      assertEquals(updates.length, events);
      assertEquals(t.replay.clock(id), start);
      assertEquals(
        await t.requests.page(id, undefined, 100),
        retainedBefore,
        "Archive reads never mutate retained live authority",
      );
      await assertRejects(() => t.page(id, continuation));
      const current = await t.page(id);
      assertEquals(current.prompt, live.prompt);
      assertEquals(current.items, live.items);
      const controller = new AbortController();
      controller.abort();
      await assertRejects(() => t.snapshot(id, undefined, controller.signal));
      if (failure === "none") {
        const detached = await t.snapshot(id);
        assert(detached.older);
        const expected = await t.snapshot(id, detached.older);
        t.subscriptions(id, 0);
        assert(t.replay.clock(id).epoch !== live.clock.epoch);
        const next = await t.snapshot(id, detached.older);
        assertEquals(next.items, expected.items);
        const resumed = await t.readSnapshotFacts(
          id,
          typed.older,
          undefined,
          signal,
        );
        assertEquals(
          resumed.items.map((row) => row.id),
          expected.items.map((row) => row.id),
        );
        t.invalidate(id);
        await assertRejects(() => t.snapshot(id, detached.older!));
        await assertRejects(() =>
          t.readSnapshotFacts(id, typed.older, undefined, signal)
        );
      }
    } finally {
      await t.stop();
    }
  });
}

Deno.test("V2 reported step.ended without a live baseline reports activity ended without legacy recovery reads", async () => {
  let messageGets = 0;
  const activities: unknown[] = [];
  const api = {
    session: {
      message: {
        get: () => {
          messageGets++;
          return Promise.resolve(assistant("msg_unseeded", 1));
        },
      },
    },
  };
  const client = {
    service: { version: "2.2.6" },
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const stream = "v2-native" as import("@otk/contract").StreamID;
  const t = new Transcript({
    client: () => client,
    policy,
    reports: {
      stream: () => stream,
      port: {
        open: () => ({ stream }),
        close() {},
        status() {},
        sessions(report) {
          if (report.activity) activities.push(...report.activity);
        },
        transcript() {},
        projects() {},
        requests() {},
      },
    },
    content() {},
    invalidated() {},
    diagnostic(error) {
      throw error;
    },
  });
  try {
    t.subscriptions(id, 1);
    await t.event({
      type: "session.step.ended",
      created: 4,
      data: {
        sessionID: "ses_fixture",
        assistantMessageID: "msg_unseeded",
        finish: "stop",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(messageGets, 0);
    assertEquals(activities, [{
      session: id,
      state: "ended",
      reply: "msg_unseeded",
      at: 4,
    }]);
  } finally {
    await t.stop();
  }
});

Deno.test("V2 contract page aligns replyRanges and questionSteps with mapped explicit native parent replyTo", async () => {
  const id = "opcv2-ses_parent_align";
  const rows: NativeMessage[] = [
    {
      id: "msg_u1",
      type: "user",
      time: { created: 1 },
      text: "First prompt",
      files: [],
    },
    {
      id: "msg_u2",
      type: "user",
      time: { created: 2 },
      text: "Second prompt",
      files: [],
    },
    {
      id: "msg_a1",
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "p" },
      time: { created: 3, completed: 4 },
      content: [{
        type: "tool",
        id: "call_q",
        name: "question",
        executed: false,
        time: { created: 3, ran: 3, completed: 4 },
        state: {
          status: "completed",
          input: {},
          content: [{ type: "text", text: "ok" }],
        },
      }],
    },
  ];
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () =>
        Promise.resolve({
          id: "ses_parent_align",
          projectID: "p",
          location: { directory: "/project" },
          time: { created: 1, updated: 4 },
        }),
    },
    message: {
      list: () => Promise.resolve({ data: [...rows].reverse(), cursor: {} }),
    },
  };
  const client = {
    service: { version: "2.2.6" },
    failureFacts: requestFailureFacts,
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy: { ...policy, prefetchbytes: 0 },
    diagnostic() {},
    content() {},
    invalidated() {},
    facts: () =>
      Promise.resolve({
        source: "sql:fixture",
        contexts: {
          msg_u1: { order: 1 },
          msg_u2: { order: 2 },
          // Explicit native parent is msg_u1, while scalar boundary keyed msg_a1 to msg_u2.
          msg_a1: { order: 3, replyTo: "msg_u1", nativeParent: "msg_u1" },
        },
        questionSteps: [{
          messageID: "msg_a1",
          turnID: "msg_u2",
          timing: {
            start: 3,
            end: 4,
            terminal: true,
            source: "native",
            busy: [{ start: 3, end: 4 }],
            waits: [],
          },
          questions: [{ callID: "call_q", askedAt: 3 }],
        }],
        metadata: {
          boundaries: [{
            turnID: "msg_u2",
            firstID: "msg_a1",
            lastID: "msg_a1",
            complete: true,
          }],
        },
      }),
  });
  try {
    t.start();
    const page = await t.listFacts(
      id,
      undefined,
      new AbortController().signal,
    );
    const ranges = page.page?.replyRanges ?? [];
    assertEquals(
      ranges.find((r) => r.turnID === "msg_u1")?.firstID,
      "msg_a1",
    );
    assertEquals(
      ranges.some((r) => r.turnID === "msg_u2" && r.firstID === "msg_a1"),
      false,
    );
    assertEquals(page.page?.questionSteps?.[0]?.turnID, "msg_u1");
  } finally {
    await t.stop();
  }
});

Deno.test("V2 page read rechecks session presentation if observe clears it during final revision read", async () => {
  const id = "opcv2-ses_pres_race";
  const rawSession = {
    id: "ses_pres_race",
    title: "Initial",
    projectID: "p",
    location: { directory: "/project" },
    time: { created: 1, updated: 4 },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () => Promise.resolve(rawSession),
    },
    message: {
      list: () => Promise.resolve({ data: [], cursor: {} }),
    },
  };
  const client = {
    service: { version: "2.2.6" },
    failureFacts: requestFailureFacts,
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy: { ...policy, prefetchbytes: 0 },
    diagnostic() {},
    content() {},
    invalidated() {},
    facts: () =>
      Promise.resolve({
        source: "sql:fixture",
        contexts: {},
        metadata: { boundaries: [] },
      }),
  });
  let revisionCalls = 0;
  const origRevision = t.requests.revision.bind(t.requests);
  t.requests.revision = async (sessionID: string) => {
    const rev = await origRevision(sessionID);
    revisionCalls++;
    // Second call is the final revision check after owner.presentation was populated.
    if (revisionCalls === 2) {
      t.observe({
        ...rawSession,
        title: "Updated Title",
        model: { providerID: "selected", id: "astra", variant: "high" },
        time: { created: 1, updated: 5 },
      });
    }
    return rev;
  };
  try {
    t.start();
    const page = await t.listFacts(
      id,
      undefined,
      new AbortController().signal,
    );
    assertEquals(page.page?.session?.id, id);
    assertEquals(page.page?.session?.title, "Updated Title");
    assertEquals(page.page?.session?.selection, {
      agent: undefined,
      model: { provider: "selected", model: "astra" },
      variant: "high",
    });
  } finally {
    await t.stop();
  }
});

for (
  const { type, choice, field, expected, subscribed } of [
    {
      type: "session.model.selected",
      choice: {
        model: { id: "astra", providerID: "selected", variant: "high" },
      },
      field: "model",
      subscribed: true,
      expected: {
        agent: undefined,
        model: { model: "astra", provider: "selected" },
        variant: "high",
      },
    },
    {
      type: "session.agent.selected",
      choice: { agent: "review" },
      field: "agent",
      subscribed: false,
      expected: { agent: "review", model: undefined, variant: undefined },
    },
  ] as const
) {
  Deno.test(`V2 empty transcript pages refresh cached selection after ${type} (subscribed: ${subscribed})`, async () => {
    let sessionReads = 0;
    const api = {
      session: {
        inbox: { list: () => Promise.resolve([]) },
        get() {
          sessionReads++;
          return Promise.resolve({
            id: "ses_fixture",
            projectID: "p",
            location: { directory: "/project" },
            time: { created: 1, updated: 2 },
          });
        },
      },
      message: { list: () => Promise.resolve({ data: [], cursor: {} }) },
    };
    const client = {
      service: { version: "2.2.6" },
      failureFacts: requestFailureFacts,
      read: <T>(run: (api: unknown) => Promise<T>) => run(api),
    } as unknown as V2Client;
    const transcript = legacyTranscriptFixture({
      publication: testPublication(),
      client: () => client,
      policy: { ...policy, prefetchbytes: 0 },
      facts: () =>
        Promise.resolve({
          source: "sql:fixture",
          contexts: {},
          metadata: { boundaries: [] },
        }),
      diagnostic(error) {
        throw error;
      },
      content() {},
      invalidated() {},
    });
    const signal = new AbortController().signal;
    try {
      transcript.start();
      if (subscribed) transcript.subscriptions(id, 1);
      const before = await transcript.listFacts(id, undefined, signal);
      assertEquals(before.page?.session?.selection?.[field], undefined);
      await transcript.event({
        type,
        data: { sessionID: "ses_fixture", ...choice },
      });
      const after = await transcript.listFacts(id, undefined, signal);
      assertEquals(after.page?.activePrompt, undefined);
      assertEquals(after.page?.session?.selection, expected);
      assertEquals(sessionReads, 1);
    } finally {
      await transcript.stop();
    }
  });
}

Deno.test("V2 cancelled page read does not map or repopulate #live when there are no pending child lookups", async () => {
  const id = "opcv2-ses_abort_map";
  const rows: NativeMessage[] = [
    {
      id: "msg_a1",
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "p" },
      time: { created: 2 },
      content: [{
        type: "tool",
        id: "call_1",
        name: "task",
        executed: false,
        time: { created: 2 },
        state: { status: "running", input: {}, metadata: {} },
      }],
    },
    {
      id: "msg_a2",
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "p" },
      time: { created: 3 },
      content: [{ type: "text", text: "still streaming" }],
    },
  ];
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () =>
        Promise.resolve({
          id: "ses_abort_map",
          projectID: "p",
          location: { directory: "/project" },
          time: { created: 1, updated: 4 },
        }),
    },
    message: {
      list: () => Promise.resolve({ data: [...rows].reverse(), cursor: {} }),
    },
  };
  const client = {
    service: { version: "2.2.6" },
    failureFacts: requestFailureFacts,
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy: { ...policy, prefetchbytes: 0 },
    diagnostic() {},
    content() {},
    invalidated() {},
    facts: () =>
      Promise.resolve({
        source: "sql:fixture",
        contexts: {
          msg_a1: { order: 1 },
          msg_a2: { order: 2 },
        },
        metadata: { boundaries: [] },
      }),
  });
  const abortController = new AbortController();
  let childCalls = 0;
  t.helperEdges.child = () => {
    childCalls++;
    return Promise.resolve(undefined);
  };
  try {
    t.start();
    const origFacts = t.options.facts!;
    t.options.facts = async (...args) => {
      const result = await origFacts(...args);
      abortController.abort(new DOMException("Cancelled", "AbortError"));
      return result;
    };
    await assertRejects(() =>
      t.listFacts(id, undefined, abortController.signal)
    );
    assertEquals(childCalls, 0);
    // Delayed delta for msg_a2 must NOT find msg_a2 in #live (must not emit part.upsert).
    const ops: { op: string; messageID?: string }[] = [];
    t.publication.bind((_sid, op) => ops.push(op), (part) => part);
    t.subscriptions(id, 1);
    await t.event({
      type: "session.message.content.updated",
      created: 10,
      data: {
        sessionID: "ses_abort_map",
        messageID: "msg_a2",
        index: 0,
        text: "stale delta",
      },
    });
    assertEquals(
      ops.some((op) => op.op === "part.upsert" && op.messageID === "msg_a2"),
      false,
    );
  } finally {
    await t.stop();
  }
});

Deno.test("2.345: the latest unanswered prompt runs with the live selection, not a surviving switch row", () => {
  const opus = { providerID: "claude-agent", id: "opus" };
  const neon = { providerID: "openrouter", id: "~google/gemini-neon-latest" };
  const live = { model: { ...neon, variant: "default" } };
  assertEquals(resolveTurnSelection({ model: opus }, undefined, live), {
    agent: undefined,
    model: live.model,
  });
  assertEquals(
    resolveTurnSelection({ agent: "plan", model: opus }, { model: neon }, {
      model: opus,
    }),
    { agent: "plan", model: neon },
  );
  assertEquals(
    liveTurnSelection({ model: live.model } as NativeSession),
    live,
  );
  assertEquals(
    liveTurnSelection({
      model: live.model,
      revert: { messageID: "msg_cut" },
    } as NativeSession),
    undefined,
  );
  assertEquals(liveTurnSelection({} as NativeSession), undefined);
  assertEquals(unansweredRunsLive(true, undefined, false, live), live);
  assertEquals(unansweredRunsLive(false, undefined, false, live), undefined);
  assertEquals(unansweredRunsLive(true, "msg_cut", false, live), undefined);
  assertEquals(unansweredRunsLive(true, undefined, true, live), undefined);

  const rows: NativeMessage[] = [
    {
      type: "model-switched",
      id: "msg_sw_opus",
      model: opus,
      time: { created: 1 },
    },
    user("msg_user_old"),
    { ...assistant("msg_asst_old", 3), model: neon },
    user("msg_user_new"),
  ];
  const scalar = rows.map((r, i) => scalarMessage(r, i));
  const facts = factsFrom(scalar, ["msg_user_new"], undefined, live);
  assertEquals(facts.contexts.msg_user_new.model, live.model);
  assertEquals(facts.metadata.prompt?.model, {
    provider: neon.providerID,
    model: neon.id,
  });
  // Without the live session (or under a cutoff) history still speaks.
  assertEquals(
    factsFrom(scalar, ["msg_user_new"]).contexts.msg_user_new.model,
    { ...opus, variant: undefined },
  );
  // A switch made after the unanswered prompt is not that prompt's model.
  const switched = factsFrom(
    [
      ...scalar,
      scalarMessage({
        type: "model-switched",
        id: "msg_sw_later",
        model: { providerID: "fake", id: "later" },
        time: { created: 9 },
      } as NativeMessage, scalar.length),
    ],
    ["msg_user_new"],
    undefined,
    { model: { providerID: "fake", id: "later", variant: undefined } },
  );
  assertEquals(switched.contexts.msg_user_new.model, {
    ...opus,
    variant: undefined,
  });
});

Deno.test("2.408: live execution-end during async listFacts fences stale metadata.openTurn so post-idle system and permission rows stay unattached", async () => {
  const id = "opcv2-ses_open_turn_race";
  const rows: NativeMessage[] = [
    { id: "msg_u1", type: "user", text: "Run", time: { created: 1 } },
    {
      id: "msg_a1",
      type: "assistant",
      agent: "build",
      model: { providerID: "p", id: "m" },
      content: [],
      time: { created: 2, completed: 3 },
    },
  ];
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () =>
        Promise.resolve({
          id: "ses_open_turn_race",
          projectID: "p",
          location: { directory: "/project" },
          time: { created: 1, updated: 4 },
        }),
    },
    message: {
      list: () => Promise.resolve({ data: [...rows].reverse(), cursor: {} }),
    },
  };
  const client = {
    service: { version: "2.2.6" },
    failureFacts: requestFailureFacts,
    read: <T>(run: (api: unknown) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const factsGate = Promise.withResolvers<void>();
  const factsStarted = Promise.withResolvers<void>();
  const updates: ContentOp[] = [];
  const t = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy: { ...policy, prefetchbytes: 0 },
    diagnostic() {},
    content(_id, op) {
      updates.push(op);
    },
    invalidated() {},
    facts: async () => {
      factsStarted.resolve();
      await factsGate.promise;
      return {
        source: "sql:fixture",
        contexts: {
          msg_u1: { order: 1 },
          msg_a1: { order: 2, replyTo: "msg_u1" },
        },
        metadata: {
          prompt: { id: "msg_u1" },
          turnAnchor: "msg_u1",
          openTurn: "msg_u1",
          boundaries: [{
            turnID: "msg_u1",
            firstID: "msg_a1",
            lastID: "msg_a1",
            complete: true,
          }],
        },
      };
    },
  });
  t.subscriptions(id, 1);
  try {
    t.start();
    const listPromise = t.listFacts(
      id,
      undefined,
      new AbortController().signal,
    );
    await factsStarted.promise;
    // Turn ends live while listFacts() is awaiting facts.
    await t.event({
      type: "session.execution.succeeded",
      created: 10,
      data: { sessionID: "ses_open_turn_race" },
    });
    factsGate.resolve();
    await listPromise;

    // Post-idle system update and permission settlement must NOT attach to stale msg_u1.
    await t.event({
      id: "evt_sys_post",
      type: "session.instructions.updated",
      created: 20,
      data: {
        sessionID: "ses_open_turn_race",
        description: "Instructions updated",
        text: "Post-idle instructions",
      },
    });
    await t.event({
      type: "permission.replied",
      created: 21,
      data: {
        sessionID: "ses_open_turn_race",
        requestID: "per_post",
        reply: "once",
      },
    });
    const sysUpsert = updates.find(
      (op) => op.op === "message.upsert" && op.message.id === "msg_sys_post",
    );
    assert(sysUpsert && sysUpsert.op === "message.upsert");
    assertEquals(
      sysUpsert.message.role === "context"
        ? sysUpsert.message.replyTo
        : undefined,
      undefined,
    );
    const permUpsert = updates.find(
      (op) =>
        op.op === "message.upsert" && op.message.id === "request:per_post",
    );
    assert(permUpsert && permUpsert.op === "message.upsert");
    assertEquals(
      permUpsert.message.role === "context"
        ? permUpsert.message.replyTo
        : undefined,
      undefined,
    );
  } finally {
    await t.stop();
  }
});
