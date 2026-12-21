// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { DEFAULT_PREFS, type Part, type UserMessage } from "@otk/protocol";
import { PartRegistry } from "../registries/renderers.ts";
import {
  createMessageLayout,
  frameAtPosition,
  groupAtPosition,
  messageFrames,
  messageLayoutRole,
  partFrames,
  partGroupHasNext,
} from "../components/message-layout.ts";
import { workRuns } from "../components/work-log.ts";
import { createTranscriptProjection } from "@otk/client";
import { recoveredRetryMessages } from "../../../tests/support/visual-recovered-retry.ts";

Deno.test("retry evidence stays acquired without becoming transcript records or failed Work strip segments", () => {
  const projection = createTranscriptProjection();
  const messages = recoveredRetryMessages("opcv2-ses_2_229");
  projection.reset(messages);
  const retry = messages.find((message) =>
    message.id === "record:evt_visual_retry"
  )!;
  const turn = projection.state.repliesByID["reply:msg_visual_retry_prompt"];
  assertEquals(projection.state.messagesByID[retry.id], retry);
  assertEquals(projection.state.records.owners[retry.id], undefined);
  const present = (part: Part) =>
    part.kind === "external" && part.activity?.tone === "error"
      ? { activity: part.activity, work: { start: 1, end: 2 }, required: true }
      : {};
  const frames = partFrames(turn.message.parts, present);
  assertEquals(
    frames.flatMap(({ parts }) => parts).some((part) =>
      part.id.endsWith(":retry")
    ),
    false,
  );
  const work = workRuns({
    parts: turn.message.parts,
    presentation: present,
    terminal: true,
    now: 3,
  });
  assertEquals(work.failed, []);
});

Deno.test("work revisions do not remount the prose segment", () => {
  const owner = createMessageLayout();
  const text: Part = { kind: "meta", id: "text" };
  const present = (part: Part) =>
    part.kind === "reasoning"
      ? {
        work: part.time,
        run: { label: "Thought", lane: "thinking" as const },
      }
      : {};
  const parts = (end?: number): Part[] => [text, {
    kind: "reasoning",
    id: "thought",
    blocks: [],
    time: { start: 100, end },
  }];
  const update = (source: Part[]) =>
    owner.update(
      "reply",
      "assistant",
      [{ messageID: "source", parts: source }],
      "prefs",
      present,
    );
  const before = update(parts(700)).frames[0].groups[0];
  for (
    const [end, weight] of [[700, 600], [1600, 1500], [undefined, 0]] as const
  ) {
    const source = parts(end);
    const next = update(source).frames[0].groups;
    assertEquals(next.map(({ id }) => id), ["text"]);
    assertStrictEquals(next[0], before);
    assertEquals(
      workRuns({
        parts: source,
        presentation: present,
        terminal: true,
        now: 2000,
      }).segments[0].weightMs,
      weight,
    );
  }
});

Deno.test("provider context never shares user bubbles or actionable prompt identity", () => {
  const message: UserMessage = {
    id: "context",
    sessionID: "session",
    role: "user",
    time: { created: 1 },
    parts: [{ kind: "meta", id: "summary" }],
  };
  const present = () => ({ text: "summary", copyable: true });
  assertEquals(messageFrames(message, present).prompt, true);
  assertEquals(
    Reflect.get(messageFrames(message, present), "userBubble"),
    true,
  );
  for (
    const origin of [
      "compaction",
      "shell",
      "synthetic",
      "system",
      "skill",
      "external",
    ] as const
  ) {
    const contextual: UserMessage = { ...message, origin };
    const frames = messageFrames(contextual, present);
    const layout = createMessageLayout().update(
      contextual.id,
      messageLayoutRole(contextual),
      [{ messageID: contextual.id, parts: contextual.parts }],
      "prefs",
      present,
    );
    assertEquals(frames.prompt, false);
    assertEquals(layout.prompt, false);
    assertEquals(Reflect.get(frames, "userBubble"), false);
    assertEquals(Reflect.get(layout, "userBubble"), false);
    const markers = () => ({ frame: "transcript" as const });
    assertEquals(
      Reflect.get(messageFrames(contextual, markers), "userBubble"),
      false,
    );
    assertEquals(
      Reflect.get(
        createMessageLayout().update(
          contextual.id,
          messageLayoutRole(contextual),
          [{ messageID: contextual.id, parts: contextual.parts }],
          "prefs",
          markers,
        ),
        "userBubble",
      ),
      false,
    );
  }
});

Deno.test("failed work stays in the work projection rather than the prose frames", () => {
  const owner = createMessageLayout();
  const answer: Part = { id: "answer", kind: "meta" };
  const present = (part: Part) =>
    part.id === "answer" ? {} : {
      work: { start: 1, end: 2 },
      required: part.kind === "external" && part.data === "failed",
    };
  for (const failed of [false, true, false]) {
    const result: Part = {
      id: "result",
      kind: "external",
      name: "fixture/result",
      data: failed ? "failed" : "completed",
    };
    const parts = [answer, result];
    const layout = owner.update(
      "reply",
      "assistant",
      [{ messageID: "source", parts }],
      "prefs",
      present,
    );
    assertEquals(layout.frames[0].groups.flatMap((group) => group.parts), [
      answer,
    ]);
    assertEquals(
      workRuns({ parts, terminal: true, now: 3, presentation: present }).failed
        .length,
      Number(failed),
    );
  }
});

Deno.test("render layout reprojects only changed source parts and keeps historical groups stable", () => {
  const part = (id: string): Part => ({ id, kind: "meta" });
  const segments = Array.from(
    { length: 102 },
    (_, i) => ({
      messageID: `step-${i}`,
      parts: [part(`text-${i}`), part(`work-${i}`)],
    }),
  );
  let visits = 0;
  const present = (value: Part) => {
    visits++;
    return {
      work: value.id.startsWith("work") ? { start: 0 } : undefined,
      copyable: true,
    };
  };
  const owner = createMessageLayout();
  const before = owner.update("reply", "assistant", segments, "prefs", present);
  const historical = before.frames[0].groups[0];
  visits = 0;
  const next = [...segments];
  next[101] = {
    ...next[101],
    parts: [part("text-101"), segments[101].parts[1]],
  };
  const after = owner.update("reply", "assistant", next, "prefs", present);
  assertEquals(visits, 1);
  assertStrictEquals(after.frames[0].groups[0], historical);
  assertEquals(after.frames[0].groups.length, 102);
  const extended = owner.update(
    "reply",
    "assistant",
    [{ messageID: "prefix", parts: [part("work-prefix")] }, ...next],
    "prefs",
    present,
  );
  assertEquals(extended.frames[0].groups.length, 102);
  assertEquals(extended.frames[0].groups[0].id, historical.id);
  assertEquals(
    extended.frames[0].groups[101].id,
    after.frames[0].groups[101].id,
  );
});

Deno.test("feature-contributed transcript framing separates markers from contiguous ordinary content without a kind dispatcher", () => {
  const registry = new PartRegistry();
  registry.register("marker", () => "marker", () => ({ frame: "transcript" }));
  registry.register("hidden", () => null, () => ({ hidden: true }));
  const input: Part[] = [
    { id: "text", kind: "text", synthetic: false, blocks: [] },
    { id: "file", kind: "file", mime: "text/plain", name: "fixture" },
    { id: "hidden", kind: "external", name: "hidden" },
    { id: "marker", kind: "external", name: "marker" },
    { id: "after", kind: "text", synthetic: false, blocks: [] },
  ];
  const frames = partFrames(
    input,
    (part) => registry.presentation(part, DEFAULT_PREFS),
  );
  assertEquals(
    frames.map((
      frame,
    ) => [frame.transcript, frame.parts.map((part) => part.id)]),
    [[false, ["text", "file"]], [true, ["marker"]], [false, ["after"]]],
  );
  assertEquals(input.map((part) => part.id), [
    "text",
    "file",
    "hidden",
    "marker",
    "after",
  ]);
});

Deno.test("a prompt confirmed by native keeps its bubble frame when every part is replaced", () => {
  const owner = createMessageLayout();
  const text = (id: string, value: string): Part => ({
    kind: "text",
    id,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text: value }] }],
  } as unknown as Part);
  const update = (parts: Part[], messageID = "msg_a") =>
    owner.update(
      "msg_a",
      "user",
      [{ messageID, parts }],
      "prefs",
      () => ({}),
    );
  const local = update([text("local-0", "Same words")]);
  const native = update([text("msg_a:text:0", "Same words")]);
  assertEquals(native.frames.map((frame) => frame.id), [local.frames[0].id]);
  assertEquals(
    native.frames[0].groups.map((group) => group.id),
    local.frames[0].groups.map((group) => group.id),
  );
  // A frame still holding a known part keeps the usual part identity.
  const appended = update([
    text("msg_a:text:0", "Same words"),
    text("msg_a:text:1", "More"),
  ]);
  assertEquals(appended.frames[0].id, local.frames[0].id);
  // Another message is a different frame.
  assertEquals(
    update([text("other:0", "x")], "msg_b").frames[0].id,
    "other:0",
  );
});

Deno.test("frame position reuse is limited to a wholesale replacement of the same kind", () => {
  const previous = [{ id: "kept", transcript: false }];
  const frame = { id: "new", transcript: false };
  assertEquals(frameAtPosition(previous, 0, frame, true, new Set()), "kept");
  assertEquals(frameAtPosition(previous, 0, frame, false, new Set()), "new");
  assertEquals(
    frameAtPosition(
      previous,
      0,
      { ...frame, transcript: true },
      true,
      new Set(),
    ),
    "new",
  );
  assertEquals(frameAtPosition(previous, 1, frame, true, new Set()), "new");
  assertEquals(
    frameAtPosition(previous, 0, frame, true, new Set(["kept"])),
    "new",
  );
});

Deno.test("group position reuse is limited to a wholesale replacement", () => {
  const previous = [{ id: "kept" }];
  assertEquals(groupAtPosition(previous, 0, "new", true, new Set()), "kept");
  assertEquals(groupAtPosition(previous, 0, "new", false, new Set()), "new");
  assertEquals(groupAtPosition(previous, 1, "new", true, new Set()), "new");
  assertEquals(groupAtPosition(undefined, 0, "new", true, new Set()), "new");
  assertEquals(
    groupAtPosition(previous, 0, "new", true, new Set(["kept"])),
    "new",
  );
});

Deno.test("partGroupHasNext marks every non-last prose group without sibling selectors", () => {
  assertEquals(partGroupHasNext([], "a"), false);
  assertEquals(partGroupHasNext([{ id: "a" }], "a"), false);
  const two = [{ id: "a" }, { id: "b" }];
  assertEquals(partGroupHasNext(two, "a"), true);
  assertEquals(partGroupHasNext(two, "b"), false);
  const three = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assertEquals(partGroupHasNext(three, "a"), true);
  assertEquals(partGroupHasNext(three, "b"), true);
  assertEquals(partGroupHasNext(three, "c"), false);
});
