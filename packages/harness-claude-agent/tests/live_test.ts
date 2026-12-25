// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  backgroundTasks,
  LiveSession,
  PromptQueue,
  resultProblem,
  taskOutcome,
  type Timing,
} from "../live.ts";
import { type Changes, Conversation } from "../messages.ts";

const one = "11111111-1111-4111-8111-111111111111";
const two = "22222222-2222-4222-8222-222222222222";
const tick = () => new Promise((resolve) => setTimeout(resolve));

/** Timers that run only when the test says so. */
export function manualTiming() {
  const timers = new Set<{ ms: number; run: () => void }>();
  const timing: Timing = {
    stopms: 1000,
    shutdownms: 500,
    refreshms: 10,
    agentms: 20,
    after(ms, run) {
      const timer = { ms, run };
      timers.add(timer);
      return () => timers.delete(timer);
    },
  };
  return {
    timing,
    pending: () => [...timers].map(({ ms }) => ms),
    fire(ms: number) {
      for (const timer of [...timers]) {
        if (timer.ms !== ms) continue;
        timers.delete(timer);
        timer.run();
      }
    },
  };
}

function session(
  { stored = false, exits = true }: { stored?: boolean; exits?: boolean } = {},
) {
  const exited = Promise.withResolvers<void>();
  if (exits) exited.resolve();
  const frames = new PromptQueue() as unknown as {
    push(frame: unknown): void;
    end(): void;
  } & AsyncIterable<unknown>;
  const calls: string[] = [], changes: Changes[] = [], states: string[] = [];
  const clock = manualTiming();
  const interrupted = Promise.withResolvers<undefined>();
  let broken: Error | undefined;
  const query = {
    async *[Symbol.asyncIterator]() {
      yield* frames;
      if (broken) throw broken;
    },
    interrupt() {
      calls.push("interrupt");
      return interrupted.promise;
    },
    setModel(model?: string) {
      calls.push(`model ${model}`);
      return Promise.resolve();
    },
    applyFlagSettings(settings: object) {
      calls.push(`flags ${JSON.stringify(settings)}`);
      return Promise.resolve();
    },
    close() {
      calls.push("close");
      frames.end();
    },
  };
  let prompts!: PromptQueue;
  const live: LiveSession = new LiveSession(
    new Conversation(),
    {
      now: () => 5,
      publish: (change) => changes.push(change),
      activity: () =>
        states.push(live.turn ? "busy" : live.terminal?.outcome ?? "idle"),
      ended: () => states.push("ended"),
      exited: () => exited.promise,
      stored: () => Promise.resolve(stored),
    },
    (queue) => {
      prompts = queue;
      return query;
    },
    {},
    clock.timing,
  );
  const send = (uuid: string, text = "go", steer = false) =>
    live.send({
      uuid,
      correlation: `c-${uuid[0]}`,
      content: [{ type: "text", text }],
    }, steer);
  return {
    live,
    send,
    calls,
    states,
    changes,
    clock,
    interrupted,
    exited,
    sent: () => prompts[Symbol.asyncIterator](),
    async frame(...values: unknown[]) {
      for (const value of values) frames.push(value);
      await tick();
    },
    async die(message?: string) {
      if (message) broken = new Error(message);
      frames.end();
      await live.done;
    },
    delivered: () =>
      changes.flatMap(({ delivered = [] }) => delivered).map((
        { correlation, state },
      ) => `${correlation} ${state}`),
  };
}

const lifecycle = (command_uuid: string, state: string) => ({
  type: "command_lifecycle",
  command_uuid,
  state,
});
const reply = (id: string, text: string) => ({
  type: "assistant",
  uuid: `frame-${id}`,
  parent_tool_use_id: null,
  message: { id, model: "m", content: [{ type: "text", text }] },
});
const success = { type: "result", subtype: "success", is_error: false };

Deno.test("a prompt runs one turn and the session stays open for the next", async () => {
  const s = session(), sent = s.send(one);
  assertEquals([s.live.settled, s.live.pending(one)], [false, true]);
  await s.frame(lifecycle(one, "queued"), lifecycle(one, "started"));
  assertEquals(await sent, "started");
  assertEquals(s.live.turn?.id, one);
  await s.frame(reply("m1", "Hi"), success);
  assertEquals([s.live.settled, s.live.idle, s.live.over], [true, true, false]);
  assertEquals(s.states, ["busy", "succeeded"]);
  assertEquals(s.delivered(), ["c-1 started"]);
  assertEquals(
    s.live.conversation.messages.map(({ id, replyTo, correlation }) => [
      id,
      replyTo,
      correlation,
    ]),
    [[one, undefined, "c-1"], ["m1", one, undefined]],
  );
  const next = s.send(two);
  await s.frame(lifecycle(two, "started"), success);
  assertEquals(await next, "started");
  assertEquals(s.states, ["busy", "succeeded", "busy", "succeeded"]);
});

Deno.test("a steer is queued, then takes its place where it was read", async () => {
  const s = session();
  void s.send(one);
  await s.frame(lifecycle(one, "started"), reply("m1", "Working"));
  const steer = s.send(two, "also this", true);
  await s.frame(lifecycle(two, "queued"));
  assertEquals(await steer, "queued");
  assertEquals(s.live.conversation.length, 2);
  // The frames themselves also say which prompts a turn has taken.
  await s.frame({ ...reply("m2", "Both"), user_message_uuids: [one, two] });
  assertEquals(s.live.conversation.messages.map(({ id }) => id), [
    one,
    "m1",
    two,
    "m2",
  ]);
  assertEquals(s.delivered(), ["c-1 started", "c-2 queued", "c-2 started"]);
  const prompts = s.sent();
  await prompts.next();
  const { value } = await prompts.next();
  assertEquals([value?.uuid, value?.priority], [two, "next"]);
});

Deno.test("a stop interrupts the turn and keeps the process", async () => {
  const s = session();
  void s.send(one);
  await s.frame(lifecycle(one, "started"), reply("m1", "Par"));
  const stopping = s.live.stop();
  s.interrupted.resolve(undefined);
  await stopping;
  await s.frame({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    terminal_reason: "aborted_streaming",
  });
  assertEquals(s.calls, ["interrupt"]);
  assertEquals([s.live.terminal?.outcome, s.live.problem], [
    "interrupted",
    undefined,
  ]);
  assertEquals(s.live.conversation.messages.at(-1)?.interrupted, true);
  assertEquals([s.clock.pending(), s.live.over], [[], false]);
});

Deno.test("a stop that does not end the turn ends the process and says so", async () => {
  const s = session();
  void s.send(one);
  await s.frame(lifecycle(one, "started"));
  void s.live.stop();
  s.clock.fire(1000);
  await s.live.done;
  assertEquals(s.calls, ["interrupt", "close"]);
  assertEquals(s.live.terminal?.outcome, "interrupted");
  assertEquals(
    s.live.problem,
    "Claude Code did not stop in time, so its process was ended.",
  );
  assertEquals(s.states.slice(-2), ["interrupted", "ended"]);
});

Deno.test("a process that dies during a turn is a failure", async () => {
  const s = session();
  void s.send(one);
  await s.frame(lifecycle(one, "started"));
  await s.die("Claude Code process exited with code 1");
  assertEquals([s.live.terminal?.outcome, s.live.problem], [
    "failed",
    "Claude Code process exited with code 1",
  ]);
});

Deno.test("an unconfirmed prompt is looked up, never sent again", async () => {
  const kept = session({ stored: true }), sent = kept.send(one);
  await kept.die();
  assertEquals(await sent, "started");
  const lost = session();
  const refused = assertRejects(() => lost.send(one)) as Promise<
    { outcome?: string }
  >;
  await lost.die();
  assertEquals((await refused).outcome, "unavailable");
  const late = await assertRejects(() => lost.send(two)) as {
    outcome?: string;
  };
  assertEquals(late.outcome, "unavailable");
});

Deno.test("background work is shown, outlives its turn and can start one", async () => {
  const s = session();
  void s.send(one);
  await s.frame(lifecycle(one, "started"), {
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [
      { task_id: "b", task_type: "local_bash", description: "Serve" },
      { task_id: "w", task_type: "local_bash", ambient: true },
    ],
  }, success);
  assertEquals(s.live.tasks.map(({ id, kind, title }) => [id, kind, title]), [
    ["b", "shell", "Serve"],
  ]);
  assertEquals([s.live.settled, s.live.idle], [true, false]);
  await s.frame(
    { type: "system", subtype: "background_tasks_changed", tasks: [] },
    reply("m9", "It ended"),
  );
  assertEquals(s.live.turn !== undefined, true);
  await s.frame(success);
  assertEquals(s.live.idle, true);
});

Deno.test("subagent output never enters the parent's conversation", async () => {
  const s = session();
  void s.send(one);
  await s.frame(lifecycle(one, "started"), {
    ...reply("sub", "inside"),
    parent_tool_use_id: "t",
  });
  assertEquals(s.live.conversation.has("sub"), false);
});

Deno.test("a failed turn tells why", async () => {
  const s = session();
  void s.send(one);
  await s.frame(lifecycle(one, "started"), reply("e", "API Error: no"), {
    ...success,
    is_error: true,
    result: "API Error: no",
  });
  assertEquals([s.live.terminal?.outcome, s.live.problem], [
    "failed",
    "API Error: no",
  ]);
  assertEquals(
    s.live.conversation.messages.at(-1)?.interrupted,
    false,
    "nobody stopped it",
  );
  assertEquals(resultProblem({ errors: ["a", 1, "b"] }), "a\nb");
  assertEquals(resultProblem({}), "Claude Code failed.");
});

Deno.test("only a real change of model or effort is applied", async () => {
  const s = session();
  const selection = { model: { model: "opus" }, variant: "high" };
  assertEquals(s.live.selects({}), false);
  assertEquals(s.live.selects(selection), true);
  await s.live.select(selection);
  await s.live.select(selection);
  assertEquals(s.calls, ["model opus", 'flags {"effortLevel":"high"}']);
});

Deno.test("growing tool arguments are shown at a limited rate", async () => {
  const s = session();
  void s.send(one);
  const event = (event: unknown) => ({
    type: "stream_event",
    parent_tool_use_id: null,
    event,
  });
  const delta = (partial_json: string) =>
    event({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json },
    });
  await s.frame(
    lifecycle(one, "started"),
    event({ type: "message_start", message: { id: "m" } }),
    event({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "t", name: "Bash" },
    }),
    delta('{"command":"ec'),
    delta("ho hi"),
  );
  const shown = () => s.live.conversation.tool("t")?.command;
  assertEquals([shown(), s.clock.pending()], ["", [10]]);
  s.clock.fire(10);
  assertEquals([shown(), s.clock.pending()], ["echo hi", []]);
});

Deno.test("a compaction command is placed after the summary it made", async () => {
  const s = session();
  void s.send(one, "/compact");
  await s.frame(
    lifecycle(one, "started"),
    { type: "system", subtype: "compact_boundary", uuid: "b" },
    {
      type: "user",
      uuid: "s",
      isSynthetic: true,
      message: { content: "Summary" },
    },
    {
      type: "user",
      uuid: "o",
      local_command_run: { command: "compact" },
      message: {
        content: "<local-command-stdout>Compacted</local-command-stdout>",
      },
    },
    success,
  );
  assertEquals(
    s.live.conversation.messages.map(({ id, origin, parts }) => [
      id,
      origin,
      parts[0].text,
    ]),
    [
      ["b", undefined, undefined],
      ["s", "compaction", "Summary"],
      [one, undefined, "/compact"],
      ["o", "synthetic", "Compacted"],
    ],
  );
});

Deno.test("housekeeping tasks are not work", () => {
  assertEquals(
    backgroundTasks({
      tasks: [{ task_id: "a", task_type: "local_agent", description: "Look" }, {
        task_type: "local_bash",
      }],
    }),
    [{
      id: "a",
      kind: "execution",
      title: "Look",
      startedAt: undefined,
    }],
  );
});

Deno.test("a subagent is told apart from its parent until it ends", async () => {
  const s = session();
  void s.send(one);
  await s.frame(lifecycle(one, "started"), {
    type: "system",
    subtype: "task_started",
    task_id: "a1",
    task_type: "local_agent",
    tool_use_id: "t",
    description: "Look",
  });
  assertEquals(s.live.run("a1")?.title, "Look");
  await s.frame({
    type: "system",
    subtype: "task_updated",
    task_id: "a1",
    patch: { status: "running" },
  });
  assertEquals(s.live.run("a1") !== undefined, true);
  await s.frame({
    type: "system",
    subtype: "task_notification",
    task_id: "a1",
    status: "completed",
  });
  assertEquals(s.live.run("a1"), undefined);
  assertEquals(
    ["completed", "failed", "killed", "stopped", "running"].map(taskOutcome),
    ["succeeded", "failed", "interrupted", "interrupted", undefined],
  );
});

Deno.test("a turn costs what the total grew by, on its last reply", async () => {
  const s = session();
  const cost = () => s.live.conversation.messages.at(-1)?.cost;
  void s.send(one);
  await s.frame(lifecycle(one, "started"), reply("m1", "a"), {
    ...success,
    total_cost_usd: 3,
  });
  assertEquals(cost(), null, "what the session cost before is not known");
  void s.send(two);
  await s.frame(lifecycle(two, "started"), reply("m2", "b"), {
    ...success,
    total_cost_usd: 5,
  });
  assertEquals(cost(), 2);
});

Deno.test("a missing sign-in is told as what to do about it", async () => {
  const s = session();
  void s.send(one);
  await s.frame(
    lifecycle(one, "started"),
    { ...reply("m1", "Please run /login"), error: "authentication_failed" },
    { ...success, is_error: true, result: "Please run /login" },
  );
  assertEquals(s.live.problem, "Run claude auth login in this container.");
});

Deno.test("a session is over only when its process is gone", async () => {
  const s = session({ exits: false });
  let done = false;
  void s.live.close().then(() => done = true);
  await s.frame();
  s.live.query.close();
  await tick();
  assertEquals([s.live.over, done], [true, false]);
  s.exited.resolve();
  await s.live.done;
});

Deno.test("shutting down interrupts a turn first, but does not wait for ever", async () => {
  const s = session();
  void s.send(one);
  await s.frame(lifecycle(one, "started"));
  const ended = s.live.shutdown();
  await tick();
  assertEquals([s.calls, s.clock.pending()], [["interrupt"], [500]]);
  await s.frame({ ...success, is_error: true });
  await ended;
  assertEquals([s.calls, s.clock.pending()], [["interrupt", "close"], []]);
  assertEquals(s.live.terminal?.outcome, "interrupted");
  const stuck = session();
  void stuck.send(one);
  await stuck.frame(lifecycle(one, "started"));
  const killed = stuck.live.shutdown();
  stuck.clock.fire(500);
  await killed;
  assertEquals(stuck.live.terminal?.outcome, "interrupted");
});

Deno.test("an older claude that announces nothing still confirms its prompts", async () => {
  const s = session(), first = s.send(one);
  await s.frame(
    { type: "system", subtype: "init" },
    reply("m1", "Hi"),
    success,
  );
  assertEquals(await first, "started");
  const second = s.send(two);
  await s.frame(success);
  assertEquals(await second, "started");
  assertEquals(s.live.conversation.messages.map(({ id }) => id), [
    one,
    "m1",
    two,
  ]);
  assertEquals(s.live.settled, true);
});
