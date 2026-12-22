// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { ReportPort, StreamID, ToolCallFact } from "@otk/contract";
import { AntigravityAdapter } from "../adapter.ts";
import { childCall } from "../children.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import { closeOpenTool } from "../protocol.ts";
import { Transcript } from "../transcript.ts";
import {
  call,
  fakeScheduler,
  scriptedAgent,
  scriptedHarness,
  scriptedID,
} from "./agent-script.ts";
import { updateText } from "./fixture.ts";
import { wrapTranscriptInvariants } from "./transcript-invariants.ts";

const parent = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const alpha = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const beta = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const first = `${alpha}:run`;
const second = `${beta}:run`;
const updates = [
  {
    sessionUpdate: "tool_call",
    toolCallId: first,
    status: "in_progress",
    rawInput: { CommandLine: "pwd" },
  },
  {
    sessionUpdate: "tool_call_update",
    toolCallId: second,
    status: "in_progress",
    rawInput: { CommandLine: "ls", Cwd: "/workspace" },
  },
  {
    sessionUpdate: "tool_call_update",
    toolCallId: first,
    status: "completed",
  },
  {
    sessionUpdate: "tool_call",
    toolCallId: `${alpha}:read`,
    status: "pending",
    title: "Read",
  },
];

Deno.test("ACP recognizes only tool IDs forwarded by another UUID session", () => {
  assertEquals(childCall(`${alpha.toUpperCase()}:call:1`, parent), {
    childId: alpha,
    innerId: "call:1",
  });
  for (
    const toolID of [
      `${parent.toUpperCase()}:a`,
      `${alpha}:`,
      "child:abc",
      "a:b:c",
    ]
  ) {
    assertEquals(childCall(toolID, parent), undefined);
  }
});

function transcript(live: boolean) {
  const stream = "children" as StreamID;
  const report: ReportPort = wrapTranscriptInvariants({
    open: () => ({ stream }),
    close() {},
    status() {},
    sessions() {},
    transcript() {},
    requests() {},
    projects() {},
  });
  const turn = new Transcript(
    ids.encode(parent),
    report,
    live ? stream : undefined,
  );
  if (live) turn.open("forwarded", 10);
  return { turn, close: () => report.close({ stream }) };
}

Deno.test("ACP groups two interleaved children identically in live and replay transcripts", () => {
  function consume(live: boolean) {
    const { turn, close } = transcript(live);
    turn.update(updateText("agent_message_chunk", "Working"), {}, 10);
    for (const update of updates) turn.update(update, {}, 11);
    turn.update(
      {
        sessionUpdate: "tool_call",
        toolCallId: `${parent}:own`,
        status: "completed",
      },
      {},
      12,
    );
    turn.update(updateText("agent_thought_chunk", "Done"), {}, 13);
    turn.end(14);
    close();
    return turn.snapshot().at(-1)!.parts.filter((part) => part.kind === "tool");
  }
  const live = consume(true), replay = consume(false);
  assertEquals(live, replay);
  assertEquals(live.map((part) => part.id), [
    `acp:child:${alpha}`,
    `acp:child:${beta}`,
    `acp:tool:${parent}:own`,
  ]);
  const [alphaPart, betaPart] = live;
  for (const part of [alphaPart, betaPart]) {
    assert(part.call);
    assertEquals(part.call.callID, part.id);
    assertEquals([part.call.kind, part.call.name, part.call.title], [
      "task",
      "Subagent",
      "Subagent",
    ]);
    assertEquals(part.call.status, "completed");
    assert(!("childSessionID" in part.call));
  }
  assertEquals(
    alphaPart.call?.children?.map((
      { callID, status, command },
    ) => [callID, status, command]),
    [
      [first, "completed", "pwd"],
      [`${alpha}:read`, "completed", undefined],
    ],
  );
  assertEquals(
    betaPart.call?.children?.map((
      { callID, status, command },
    ) => [callID, status, command]),
    [
      [second, "completed", "ls"],
    ],
  );
});

Deno.test("ACP settles open descendants of completed tool groups", () => {
  const group: ToolCallFact = {
    kind: "task",
    callID: "outer",
    status: "completed",
    time: {},
    children: [{
      kind: "task",
      callID: "inner",
      status: "completed",
      time: {},
      children: [{ kind: "bash", callID: "cmd", status: "running", time: {} }],
    }],
  };
  const settled = closeOpenTool(group, "error", "Interrupted");
  assertEquals(settled.status, "completed");
  assertEquals(settled.children?.[0]?.status, "completed");
  const command = settled.children?.[0]?.children?.[0];
  assertEquals([command?.status, command?.error], ["error", "Interrupted"]);
});

Deno.test("ACP forwards the actual child command to approvals and closes nested tools on cancel", async () => {
  const agent = scriptedAgent(), time = fakeScheduler();
  const f = scriptedHarness(agent, (context) =>
    new AntigravityAdapter(
      context,
      15_000,
      90_000,
      { scheduler: time.scheduler, settlems: 1 },
    ));
  await f.start();
  try {
    await f.prompt.send!({
      id: scriptedID,
      correlation: "open",
      parts: [{ kind: "text", text: "Open a session" }],
    }, call);
    const peer = agent.connections[0];
    for (const update of updates) await peer.update(scriptedID, update);
    const approval = peer.ask({
      sessionId: ids.decode(scriptedID),
      toolCall: { toolCallId: second },
      options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }],
    });
    void approval.catch(() => {});
    await f.waitFor((event) =>
      event.kind === "requests" && !!event.value.upsert?.length
    );
    const permissions = f.native.capabilities.permissions!;
    const { items } = await permissions.list!({ id: scriptedID }, call);
    assertEquals(items.length, 1);
    assertEquals(items[0].detail, {
      kind: "bash",
      command: "ls",
      cwd: "/workspace",
    });
    await permissions.reply!({ requestID: items[0].id, optionId: "yes" }, call);
    assertEquals(await approval, {
      outcome: { outcome: "selected", optionId: "yes" },
    });

    await f.prompt.abort!({ id: scriptedID }, call);
    time.advance(1);
    const terminal = f.observed.flatMap((event) =>
      event.kind === "transcript" ? event.value.upsert?.messages ?? [] : []
    ).findLast((message) => message.terminal && message.interrupted);
    assert(terminal);
    const groups = terminal.parts.map((part) => part.call!);
    assertEquals(groups.map(({ callID, status }) => [callID, status]), [
      [`acp:child:${alpha}`, "error"],
      [`acp:child:${beta}`, "error"],
    ]);
    assertEquals(
      groups.flatMap((group) => group.children ?? []).map(
        ({ callID, status }) => [callID, status],
      ),
      [
        [first, "completed"],
        [`${alpha}:read`, "error"],
        [second, "error"],
      ],
    );
    assertEquals(time.timers(), 0);
  } finally {
    await f.native.stop();
  }
});
