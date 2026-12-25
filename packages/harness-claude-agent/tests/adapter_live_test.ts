// SPDX-License-Identifier: LGPL-3.0-only
/** The adapter over a scripted query. What the real `claude` does with the same
 * calls is in the `real-*.ts` scripts. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  CanUseTool,
  Options,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { PromptSendInput, SessionID } from "@otk/contract";
import { ClaudeAdapter } from "../adapter.ts";
import { PromptQueue } from "../live.ts";
import type { SdkFunctions } from "../sdk.ts";
import { call, environment, recordingContext } from "./fixture.ts";
import { localPlace } from "./place.ts";

type Outcome = { code?: string; outcome?: string };

/** Each query answers its prompts when the test calls `reply`. */
async function setup() {
  const home = await Deno.makeTempDir();
  await Deno.writeTextFile(`${home}/claude`, "#!/bin/sh\necho '{}'\n", {
    mode: 0o755,
  });
  const recording = recordingContext(), queries: Query[] = [];
  class Query {
    readonly frames = new PromptQueue() as unknown as
      & AsyncIterable<unknown>
      & { push(frame: unknown): void; end(): void };
    readonly prompts: SDKUserMessage[] = [];
    readonly calls: string[] = [];
    constructor(
      input: AsyncIterable<SDKUserMessage>,
      readonly options: Options,
    ) {
      queries.push(this);
      void (async () => {
        for await (const prompt of input) {
          this.prompts.push(prompt);
          this.frames.push({
            type: "command_lifecycle",
            command_uuid: prompt.uuid,
            state: "started",
          });
        }
        this.frames.end();
      })();
    }
    [Symbol.asyncIterator]() {
      return this.frames[Symbol.asyncIterator]();
    }
    interrupt() {
      this.calls.push("interrupt");
      return Promise.resolve(undefined);
    }
    setModel(model?: string) {
      this.calls.push(`model ${model}`);
      return Promise.resolve();
    }
    applyFlagSettings() {
      return Promise.resolve();
    }
    close() {
      this.calls.push("close");
      this.frames.end();
    }
    reply(text = "Yes") {
      const id = crypto.randomUUID();
      this.frames.push({
        type: "assistant",
        uuid: `f-${id}`,
        parent_tool_use_id: null,
        message: { id, model: "m", content: [{ type: "text", text }] },
      });
      this.frames.push({ type: "result", is_error: false, total_cost_usd: 1 });
    }
  }
  const functions = {
    foldSessionSummary: () => ({ sessionId: "", mtime: 0, data: {} }),
    listSessions: () => Promise.resolve([]),
    query: ({ prompt, options }: {
      prompt: AsyncIterable<SDKUserMessage>;
      options: Options;
    }) => new Query(prompt, options),
  } as unknown as SdkFunctions;
  const start = async () => {
    const adapter = new ClaudeAdapter(
      recording.context,
      () => Promise.resolve(functions),
    );
    await adapter.start({
      environment: environment(
        localPlace({ HOME: home, PATH: `${home}:/usr/bin:/bin` }).process,
      ),
      settings: {},
    });
    return adapter;
  };
  const adapter = await start();
  const { capabilities } = adapter;
  const settled = async (test: () => unknown) => {
    while (!test()) await new Promise((resolve) => setTimeout(resolve));
  };
  return {
    ...recording,
    adapter,
    capabilities,
    queries,
    start,
    settled,
    async create() {
      const { session } = await capabilities["sessions.create"]!.create!({
        workspace: { kind: "directory", path: home },
        title: "New",
        idempotencyKey: "k",
      }, call());
      return session.id;
    },
    hold: (id: SessionID) =>
      capabilities["sessions.live"]!.hold!({ ids: [id] }, call()),
    release: (id: SessionID) =>
      capabilities["sessions.live"]!.release!({ ids: [id] }, call()),
    send: (id: SessionID, more: Partial<PromptSendInput> = {}) =>
      capabilities.prompt!.send!({
        id,
        correlation: crypto.randomUUID(),
        parts: [{ kind: "text", text: "go" }],
        ...more,
      }, call()),
    state: (id: SessionID) =>
      recording.of("sessions").flatMap(({ upsert = [] }) => upsert).findLast((
        row,
      ) => row.id === id)?.activity?.state,
    [Symbol.asyncDispose]: async () => {
      await adapter.stop();
      await Deno.remove(home, { recursive: true });
    },
  };
}

Deno.test("a new session exists before its first prompt, also after a restart", async () => {
  await using otk = await setup();
  const id = await otk.create();
  const find = async (adapter: ClaudeAdapter) => [
    (await adapter.sessions.get({ id }, call())).session.title,
    (await adapter.sessions.list({}, call())).items.map(({ id }) => id),
    (await adapter.messages.list({ id }, call())).items,
  ];
  assertEquals(await find(otk.adapter), ["New", [id], []]);
  const next = await otk.start();
  assertEquals(await find(next), ["New", [id], []]);
  await next.stop();
  assertEquals(otk.queries, []);
});

Deno.test("the first prompt starts the session with the user's own settings", async () => {
  await using otk = await setup();
  const id = await otk.create();
  await otk.hold(id);
  await otk.send(id, {
    selection: { model: { model: "opus" }, variant: "high" },
  });
  const [{ options }] = otk.queries;
  assertEquals(
    [options.sessionId, options.resume, options.model, options.effort],
    [id.slice("clav1-".length), undefined, "opus", "high"],
  );
  assertEquals(options.title, "New");
  assertEquals(options.settingSources, ["user", "project", "local"]);
  assertEquals(options.systemPrompt, { type: "preset", preset: "claude_code" });
  assert(!("permissionMode" in options), "the user's settings decide the mode");
  assert(!("sessionStore" in options));
  assertEquals(otk.state(id), "busy");
});

Deno.test("a busy session takes a steer, not a second prompt", async () => {
  await using otk = await setup();
  const id = await otk.create();
  await otk.hold(id);
  await otk.send(id);
  const second = await otk.send(id);
  assertEquals(second.state, "blocked");
  const other = await otk.send(id, {
    delivery: "steer",
    selection: { model: { model: "opus" } },
  });
  assertEquals("blocker" in other && other.blocker, "selection-needs-idle");
  await otk.send(id, { delivery: "steer" });
  assertEquals(otk.queries[0].prompts.map(({ priority }) => priority), [
    undefined,
    "next",
  ]);
  otk.queries[0].reply();
  await otk.settled(() => otk.state(id) === "ended");
  await otk.send(id, { selection: { model: { model: "opus" } } });
  assertEquals([otk.queries.length, otk.queries[0].calls], [1, ["model opus"]]);
});

Deno.test("an idle session is closed when it is released, a working one later", async () => {
  await using otk = await setup();
  const id = await otk.create();
  await otk.hold(id);
  await otk.send(id);
  await otk.release(id);
  assertEquals(otk.state(id), "busy");
  otk.queries[0].reply();
  await otk.settled(() => otk.state(id) === "idle");
  await otk.send(id);
  assertEquals(otk.queries.length, 2);
});

Deno.test("prompts Claude Code would misunderstand are refused", async () => {
  await using otk = await setup();
  const id = await otk.create();
  for (
    const more of [
      { parts: [] },
      { parts: [{ kind: "text", text: "/clear" }] },
      { mode: "shell" },
      { id: `${id}_a1` as SessionID },
    ]
  ) await assertRejects(() => otk.send(id, more));
  assertEquals(otk.queries, []);
});

Deno.test("an ask reaches OTK, and is gone when its process ends", async () => {
  await using otk = await setup();
  const id = await otk.create();
  await otk.hold(id);
  await otk.send(id);
  const ask = otk.queries[0].options.canUseTool as CanUseTool;
  const answer = ask("Bash", { command: "ls" }, {
    signal: new AbortController().signal,
    toolUseID: "t",
    requestId: "r",
  });
  const { permissions } = otk.capabilities;
  const list = async () =>
    (await permissions!.list!({ id }, call())).items.map(({ id }) => id);
  assertEquals(await list(), ["r"]);
  otk.queries[0].frames.end();
  assertEquals((await answer)?.behavior, "deny");
  assertEquals(await list(), []);
  await otk.settled(() => otk.state(id) === "idle");
});

Deno.test("a session that works is not removed; an idle one is ended first", async () => {
  await using otk = await setup();
  const id = await otk.create();
  const { remove, rename } = otk.capabilities["sessions.actions"]!;
  assertEquals(
    (await rename!({ id, title: " Better " }, call())).session.title,
    "Better",
  );
  await otk.hold(id);
  await otk.send(id);
  const error = await assertRejects(() => remove!({ id }, call())) as Outcome;
  assertEquals(error.code, "native-busy");
  otk.queries[0].reply();
  await otk.settled(() => otk.state(id) === "ended");
  await remove!({ id }, call());
  assertEquals(otk.of("sessions").at(-1)?.remove, [id]);
  assertEquals(otk.stored.size, 0);
  await assertRejects(() => otk.adapter.sessions.get({ id }, call()));
});

Deno.test("a missing sign-in is a problem of a connected instance until a reply", async () => {
  await using otk = await setup();
  const id = await otk.create();
  await otk.hold(id);
  await otk.send(id);
  otk.queries[0].frames.push({
    type: "assistant",
    uuid: "x",
    parent_tool_use_id: null,
    error: "authentication_failed",
    message: { id: "s", model: "<synthetic>", content: [] },
  });
  const problems = () =>
    otk.of("status").filter((status) => "problem" in status).map((
      { state, problem },
    ) => [state, problem?.text]);
  const text = "Run claude auth login in this container.";
  await otk.settled(() => problems().length === 2);
  assertEquals(problems().at(-1), ["connected", text]);
  otk.queries[0].reply();
  await otk.settled(() => problems().length === 3);
  assertEquals(problems().at(-1), ["connected", undefined]);
});

Deno.test("what a terminal added is shown when the session starts again", async () => {
  await using otk = await setup();
  const id = await otk.create();
  await otk.hold(id);
  await otk.send(id);
  const snapshots = () =>
    otk.of("transcript").filter(({ snapshot }) => snapshot).length;
  assertEquals(snapshots(), 2, "one when held, one when claude starts");
});
