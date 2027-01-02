// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertExists,
  assertStrictEquals,
} from "@std/assert";
import ts from "typescript";
import type { MessageBodyFrame } from "../components/Message.tsx";
import {
  DEFAULT_PREFS,
  isAssistantTerminal,
  type Part,
  type UserMessage,
} from "@otk/protocol";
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
import {
  activeTurnKey,
  countLabel,
  createSessionActivityCut,
  createTranscriptProjection,
  helperOpenLabel,
  OPEN_HELPER,
  projectTurnActivity,
  segmentTime,
} from "@otk/client";
import { tailNewerPresentation } from "../components/transcript-status.ts";
import { derivedValue, knownDerived } from "@otk/protocol";
import { recoveredRetryMessages } from "../../../tests/support/visual-recovered-retry.ts";
import { rules } from "../../../tests/arch/styles.ts";

/** Evaluate the real frame's JSX attributes without importing a DOM runtime. */
async function messageBodyFrameAttributes() {
  const source = await Deno.readTextFile(
    new URL("../components/Message.tsx", import.meta.url),
  );
  const file = ts.createSourceFile(
    "Message.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const frame = file.statements.find((node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === "MessageBodyFrame"
  );
  assertExists(frame);
  const { outputText } = ts.transpileModule(
    frame.getText(file).replace("export ", ""),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ESNext,
        jsx: ts.JsxEmit.React,
        jsxFactory: "capture",
      },
    },
  );
  return new Function("capture", `${outputText}\nreturn MessageBodyFrame;`)(
    (_tag: string, props: Record<string, unknown>) => props,
  ) as (
    props: Parameters<typeof MessageBodyFrame>[0],
  ) => Record<string, unknown>;
}

Deno.test("MessageBodyFrame marks only uncommitted user bubbles and clears committed paint", async () => {
  const frame = await messageBodyFrameAttributes();
  for (const uncommitted of [true, false, undefined, true, false]) {
    const props = frame({ user: true, uncommitted, children: "Prompt" });
    const [base, flags] = props.class as [string, Record<string, boolean>];
    assertEquals(base, "otk-user-bubble");
    assertEquals(!!flags["is-uncommitted"], !!uncommitted);
    assertEquals(flags["otk-surface-glimmer"], !!uncommitted);
    assertEquals(props["data-uncommitted"], uncommitted ? "true" : undefined);
  }
  for (const props of [{}, { user: true, transcript: true }]) {
    const attributes = frame({ ...props, uncommitted: true, children: "Body" });
    const [, flags] = attributes.class as [string, Record<string, boolean>];
    assertEquals(!!flags["is-uncommitted"], false);
    assertEquals(!!flags["otk-surface-glimmer"], false);
    assertEquals(attributes["data-uncommitted"], undefined);
  }
  const paused = frame({
    user: true,
    uncommitted: true,
    glimmer: false,
    children: "Prompt",
  });
  const [, pausedFlags] = paused.class as [string, Record<string, boolean>];
  assertEquals(pausedFlags["is-uncommitted"], true);
  assertEquals(pausedFlags["otk-surface-glimmer"], false);
});

Deno.test("Message binds uncommitted bubble paint to its single prompt projection", async () => {
  const source = await Deno.readTextFile(
    new URL("../components/Message.tsx", import.meta.url),
  );
  assert(
    source.includes("uncommitted={isUncommittedPromptView(promptBubble())}"),
  );
  assert(source.includes("glimmer={isAnimatingPromptView(promptBubble())}"));
  const css = await Deno.readTextFile(
    new URL("../components/Message.css", import.meta.url),
  );
  const selector = ".otk-surface-glimmer";
  assert(
    !css.includes(".otk-user-bubble.is-uncommitted"),
    "Message.css must not override bubble paint",
  );
  assertEquals(
    rules(css).find((rule) => rule.selector === ".otk-user-bubble")
      ?.declarations.get("background"),
    "var(--otk-bubble)",
  );
  assert(
    source.includes('import ResponseProgress from "./ResponseProgress.tsx"'),
  );
  const progress = await Deno.readTextFile(
    new URL("../components/ResponseProgress.tsx", import.meta.url),
  );
  assert(progress.includes('import "./ResponseProgress.css"'));
  const motion = rules(
    await Deno.readTextFile(
      new URL("../components/ResponseProgress.css", import.meta.url),
    ),
  );
  const glimmer = motion.find((rule) =>
    rule.selector === selector && !rule.condition
  );
  assertExists(glimmer);
  assertEquals(
    Object.fromEntries(glimmer.declarations),
    {
      "background-image":
        "linear-gradient(110deg,transparent 30%,color-mix(in srgb,var(--otk-fg-3) 14%,transparent) 50%,transparent 70%)",
      "background-size": "260% 100%",
      "animation": "otk-response-glimmer 2.4s linear infinite",
    },
    "Uncommitted glimmer must change paint only, never bubble layout",
  );
  for (
    const rule of motion.filter((rule) =>
      rule.condition === "@keyframes otk-response-glimmer"
    )
  ) {
    assertEquals([...rule.declarations.keys()], ["background-position"]);
  }
  assert(
    motion.some((rule) => rule.condition === "@keyframes otk-response-glimmer"),
  );
  for (
    const [target, condition] of [
      [`:root[data-otk-animations-off] ${selector}`, ""],
      [selector, "@media (prefers-reduced-motion:reduce)"],
    ]
  ) {
    const suppressed = motion.find((rule) =>
      rule.selector === target && rule.condition === condition
    );
    assertExists(suppressed, `${target} ${condition}`);
    assertEquals(
      Object.fromEntries(suppressed.declarations),
      { animation: "none", "background-image": "none" },
      "Motion suppression must remove the glimmer without hiding or resizing the bubble",
    );
  }
});

/** Exercise the real component functions with JSX captured instead of a DOM. */
async function activityComponent(
  path: string,
  name: string,
  bindings: Record<string, unknown>,
): Promise<(props: Record<string, unknown>) => unknown> {
  const source = await Deno.readTextFile(new URL(path, import.meta.url));
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const declaration = file.statements.find((node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === name
  );
  assertExists(declaration);
  const { outputText } = ts.transpileModule(
    declaration.getText(file).replace("export default ", "").replace(
      "export ",
      "",
    ),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ESNext,
        jsx: ts.JsxEmit.React,
        jsxFactory: "capture",
        jsxFragmentFactory: "Fragment",
      },
    },
  );
  const capture = (
    tag: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): unknown => {
    const inputs = {
      ...props,
      children: children.length === 1 ? children[0] : children,
    };
    return typeof tag === "function" ? tag(inputs) : { tag, children };
  };
  const show = (props: Record<string, unknown>) =>
    props.when
      ? typeof props.children === "function"
        ? props.children(() => props.when)
        : props.children
      : props.fallback;
  const deps = { capture, Fragment: "fragment", Show: show, ...bindings };
  return new Function(...Object.keys(deps), `${outputText}\nreturn ${name};`)(
    ...Object.values(deps),
  );
}

function activityText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(activityText).join("");
  if (value && typeof value === "object" && "children" in value) {
    return activityText(value.children);
  }
  return "";
}

Deno.test("2.481b: recorded reasoning renders Thought without live paint or a dangling for", async () => {
  const render = await activityComponent(
    "../components/Reasoning.tsx",
    "Reasoning",
    {
      transcriptDisclosureIdentity: () => () => ({}),
      segmentTime,
      Disclosure: (props: unknown) => props,
      ActivityIcon: "icon",
      ActivityIndicator: "spinner",
      TreeNode: "tree",
      TreeItem: "item",
      Blocks: "blocks",
      TimeText: "time",
    },
  );
  for (const live of [true, false, undefined]) {
    const view = render({
      live,
      mode: "hide",
      part: {
        id: "r",
        kind: "reasoning",
        time: { start: 0 },
        blocks: [],
      },
    }) as { labelContent(): unknown; lead(): unknown };
    assertEquals(
      activityText(view.labelContent()),
      live ? "Thinking..." : "Thought",
    );
    assertEquals(view.lead(), { tag: live ? "spinner" : "icon", children: [] });
  }
  const measured = render({
    live: true,
    mode: "hide",
    part: {
      id: "r",
      kind: "reasoning",
      time: { start: 0, end: 1000 },
      blocks: [],
    },
  }) as { labelContent(): unknown; lead(): unknown };
  assertEquals(activityText(measured.labelContent()).trim(), "Thought for");
  assertEquals(measured.lead(), { tag: "icon", children: [] });
});

Deno.test("2.481b: TaskTool current progress follows live eligibility, not stale running status", async () => {
  const render = await activityComponent(
    "../components/tools/TaskTool.tsx",
    "TaskTool",
    {
      createMemo: (fn: unknown) => fn,
      useCommandPorts: () => ({ commands: {} }),
      derivedValue,
      segmentTime,
      helperOpenLabel,
      OPEN_HELPER,
      countLabel,
      MetaText: "meta",
      ActionButton: "button",
      ToolOutput: "output",
    },
  );
  const call = {
    tool: "task",
    callID: "c",
    status: "running",
    time: { start: 0 },
    progress: {
      progress: knownDerived(
        { current: { name: "Read", title: "plan.md" }, toolCount: 1 },
        "fixture",
        1,
      ),
    },
  };
  for (const live of [true, false, undefined]) {
    assertEquals(
      activityText(render({ call, live, open: {} })).includes("Read plan.md"),
      !!live,
    );
  }
});

Deno.test("2.481b: ToolFrame spinner gate requires explicit live and no permission wait", async () => {
  const source = await Deno.readTextFile(
    new URL("../components/tools/ToolFrame.tsx", import.meta.url),
  );
  const file = ts.createSourceFile(
    "ToolFrame.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let expression: ts.Expression | undefined;
  function inspect(node: ts.Node): void {
    if (
      ts.isJsxAttribute(node) && node.name.getText(file) === "when" &&
      node.initializer && ts.isJsxExpression(node.initializer) &&
      node.initializer.expression?.getText(file).includes("props.live")
    ) {
      expression = node.initializer.expression;
    }
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  assertExists(expression);
  const gate = new Function("props", `return ${expression.getText(file)};`);
  for (const live of [true, false, undefined]) {
    for (const waiting of [true, false]) {
      assertEquals(
        gate({ live, waiting, call: { status: "running" } }),
        live === true && !waiting,
      );
    }
  }
});

Deno.test("2.481b: a live context record owns progress, never assistant prose streaming", async () => {
  const source = await Deno.readTextFile(
    new URL("../components/SessionView.tsx", import.meta.url),
  );
  const file = ts.createSourceFile(
    "SessionView.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let expression: ts.Expression | undefined;
  function inspect(node: ts.Node): void {
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(file) === "messageTerminal"
    ) {
      expression = node.initializer;
    }
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  assertExists(expression);
  const terminal = new Function(
    "message",
    "isAssistantTerminal",
    `return ${expression.getText(file)};`,
  );
  const message = {
    role: "context",
    id: "record",
    sessionID: "s",
    time: { created: 0 },
    parts: [],
  } as const;
  const activity = projectTurnActivity(
    createSessionActivityCut(undefined, undefined, true),
    {
      isActiveTurn: true,
      isTailSlice: true,
      hasActiveRecord: true,
      messageTerminal: terminal(() => message, isAssistantTerminal),
    },
  );
  assertEquals(activity, {
    live: true,
    streaming: false,
    progress: true,
    counting: true,
  });
});

Deno.test("2.481b: running sessions retain newer-message recovery until live content is resident", async () => {
  const source = await Deno.readTextFile(
    new URL("../components/SessionView.tsx", import.meta.url),
  );
  const file = ts.createSourceFile(
    "SessionView.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let expression: ts.Expression | undefined;
  function inspect(node: ts.Node): void {
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(file) === "liveStreaming"
    ) expression = node.initializer;
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  assertExists(expression);
  const residentProgress = new Function(
    "cut",
    "liveReplyKey",
    "progressRecord",
    `return ${expression.getText(file)};`,
  );
  const cut = createSessionActivityCut(undefined, undefined, true);
  const projection = createTranscriptProjection();
  projection.reset([{
    id: "old",
    sessionID: "s",
    role: "assistant",
    time: { created: 0, completed: 1 },
    agent: "build",
    cost: null,
    interrupted: false,
    parts: [],
    tokens: {
      input: null,
      output: null,
      reasoning: null,
      cache: { read: null, write: null },
    },
  }, {
    id: "new",
    sessionID: "s",
    role: "user",
    time: { created: 2 },
    parts: [],
  }]);
  const liveReplyKey = () =>
    activeTurnKey(
      cut,
      projection.state.replyIDs,
      projection.state.repliesByID,
      projection.state.queuedIDs,
    );
  assertEquals(liveReplyKey(), undefined);
  for (
    const newerMessages of [
      { kind: "loading" },
      { kind: "failed", retry: () => Promise.resolve() },
    ] as const
  ) {
    for (
      const [reply, record, expected] of [
        [undefined, undefined, newerMessages.kind],
        ["reply:new", undefined, "none"],
        [undefined, "record:active", "none"],
      ] as const
    ) {
      assertEquals(
        tailNewerPresentation({
          newerMessages,
          messageCount: projection.state.messageIDs.length,
          liveStreaming: residentProgress(
            () => cut,
            reply ? () => reply : liveReplyKey,
            () => record,
          ),
        }),
        expected,
      );
    }
  }
});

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

Deno.test("plugin attribution preserves real user prompt bubbles", () => {
  const message: UserMessage = {
    id: "plugin-prompt",
    sessionID: "session",
    role: "user",
    origin: {
      kind: "plugin",
      source: "builtin",
      pluginId: "session-babysitter",
      label: "Session Babysitter",
    },
    time: { created: 1 },
    parts: [{ kind: "meta", id: "text" }],
  };
  const present = () => ({ text: "Prompt", copyable: true });
  assertEquals(messageLayoutRole(message), "user");
  assertEquals(messageFrames(message, present).prompt, true);
  assertEquals(messageFrames(message, present).userBubble, true);
  const layout = createMessageLayout().update(
    message.id,
    messageLayoutRole(message),
    [{ messageID: message.id, parts: message.parts }],
    "prefs",
    present,
  );
  assertEquals(layout.prompt, true);
  assertEquals(layout.userBubble, true);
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
    assertEquals(messageLayoutRole(contextual), "context");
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
