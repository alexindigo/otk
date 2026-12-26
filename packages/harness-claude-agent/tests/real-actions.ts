// SPDX-License-Identifier: LGPL-3.0-only
/** Rename, fork, remove, compact, subagents, cost and sign-in with the real
 * `claude` through the whole adapter, started by path: see `real-live.ts`. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { MessageFact } from "@otk/contract";
import {
  bash,
  comparable,
  realAdapter,
  say,
  texts,
  use,
} from "./adapter-real.ts";
import { call } from "./fixture.ts";
import { decodeID } from "../ids.ts";

const allowBash = { permissions: { allow: ["Bash"] } };

Deno.test("a new name stays, through later turns and a restart", async () => {
  await using otk = await realAdapter(({ prompt }) => say(prompt.slice(-6)));
  const id = await otk.create(),
    { rename } = otk.adapter.capabilities["sessions.actions"]!;
  await otk.send(id, "first");
  await otk.until(() => otk.ended(id));
  const { session } = await rename!({ id, title: "By hand" }, call());
  assertEquals(session.title, "By hand");
  await otk.send(id, "second");
  await otk.until(() => otk.ended(id));
  await otk.restart();
  const title = async () =>
    (await otk.adapter.sessions.get({ id }, call())).session.title;
  assertEquals(await title(), "By hand");
  await otk.send(id, "third");
  await otk.until(() => otk.ended(id));
  await otk.restart();
  assertEquals(await title(), "By hand");
});

Deno.test("a fork keeps everything up to its message and goes its own way", async () => {
  await using otk = await realAdapter(
    ({ prompt, result }) =>
      result
        ? say("Ran it.")
        : prompt.includes("run")
        ? bash("echo ran")
        : say(`Heard ${prompt.slice(-5)}`),
    allowBash,
  );
  const id = await otk.create();
  for (const prompt of ["run it", "later"]) {
    await otk.send(id, prompt);
    await otk.until(() => otk.ended(id));
  }
  const before = await otk.history(id),
    { fork } = otk.adapter.capabilities["sessions.actions"]!;
  const whole = (await fork!({ id }, call())).session;
  assertEquals(texts(await otk.history(whole.id)), texts(before));
  // Up to the message with the command: its result belongs to it.
  const part = (await fork!({ id, through: before[1].id }, call())).session;
  assertEquals(texts(await otk.history(part.id)), [
    ["user", "run it"],
    ["assistant", "Working.", "ran"],
  ]);
  await otk.send(part.id, "other");
  await otk.until(() => otk.activity(part.id)?.state !== "busy");
  assertEquals(texts(await otk.history(part.id)).at(-1), [
    "assistant",
    "Heard other",
  ]);
  assertEquals(comparable(await otk.history(id)), comparable(before));
  await assertRejects(() => fork!({ id, through: "no such" }, call()));
});

Deno.test("a removed session is gone from the container", async () => {
  await using otk = await realAdapter(() => say("Yes."));
  const id = await otk.create();
  await otk.send(id, "first");
  await otk.until(() => otk.ended(id));
  const { remove } = otk.adapter.capabilities["sessions.actions"]!;
  await remove!({ id }, call());
  assertEquals((await otk.adapter.sessions.list({}, call())).items, []);
  await assertRejects(() => otk.adapter.messages.list({ id }, call()));
  await assertRejects(() =>
    otk.place.plainClaude("-p", "x", "--resume", decodeID(id).session)
  );
});

Deno.test("compacting keeps the earlier messages readable", async () => {
  await using otk = await realAdapter(({ prompt }) =>
    say(prompt.includes("go on now") ? "After." : "Before.")
  );
  const id = await otk.create();
  await otk.send(id, "one");
  await otk.until(() => otk.ended(id));
  await otk.adapter.capabilities["sessions.actions"]!.compact!(
    { id, model: { model: "default" } },
    call(),
  );
  await otk.until(() => otk.ended(id));
  await otk.send(id, "go on now");
  await otk.until(() => otk.ended(id));
  const live = await otk.history(id);
  assertEquals(
    live.map(({ role, origin, parts }) => [
      role,
      origin,
      origin === "compaction" ? "summary" : parts[0].text ?? parts[0].kind,
    ]),
    [
      ["user", undefined, "one"],
      ["assistant", undefined, "Before."],
      ["context", undefined, "compaction"],
      ["user", "compaction", "summary"],
      ["user", undefined, "/compact"],
      ["user", "synthetic", "Compacted"],
      ["user", undefined, "go on now"],
      ["assistant", undefined, "After."],
    ],
  );
  await otk.restart();
  assertEquals(comparable(await otk.history(id)), comparable(live));
});

Deno.test("a subagent is a session under the call that started it", async () => {
  await using otk = await realAdapter(({ request, result, prompt }) => {
    const mine = JSON.stringify(request.messages);
    if (mine.includes("SUBTASK") && !mine.includes("begin")) {
      return result ? say("Found it.") : bash("sleep 1; echo inside");
    }
    if (prompt.includes("task-notification")) return say("It is done.");
    return result ? say("Waiting.") : use("Agent", {
      description: "Look around",
      prompt: "SUBTASK look",
      subagent_type: "general-purpose",
    });
  }, allowBash);
  const id = await otk.create();
  await otk.send(id, "begin");
  const children = () =>
    otk.of("sessions").flatMap(({ upsert = [] }) => upsert).filter((
      { parentID },
    ) => parentID === id);
  await otk.until(() => children().length);
  const [child] = children();
  assertEquals([child.title, child.activity?.state], ["Look around", "busy"]);
  await otk.until(() =>
    children().at(-1)?.activity?.state === "ended" && otk.ended(id)
  );
  assertEquals(
    children().at(-1)?.activity?.terminal?.outcome,
    "succeeded",
  );
  const last = await otk.history(id);
  assertEquals(last[1].parts[0].call?.childSessionID, child.id);
  await otk.restart();
  const listed = await otk.adapter.sessions.children({ id }, call());
  assertEquals(listed.items.map(({ id, title }) => [id, title]), [[
    child.id,
    "Look around",
  ]]);
  assertEquals(texts(await otk.history(child.id)), [
    ["user", "SUBTASK look"],
    ["assistant", "Working.", "inside"],
    ["assistant", "Found it."],
  ]);
  assertEquals(
    (await otk.history(id))[1].parts[0].call?.childSessionID,
    child.id,
  );
  await assertRejects(() => otk.send(child.id, "hello"));
});

Deno.test("a held subagent shows its output while it works", async () => {
  await using otk = await realAdapter(({ request, result }) => {
    const mine = JSON.stringify(request.messages);
    if (mine.includes("SUBTASK") && !mine.includes("begin")) {
      return result ? say("Found it.") : bash("sleep 3; echo inside");
    }
    return result ? say("Waiting.") : use("Agent", {
      description: "Look around",
      prompt: "SUBTASK look",
      subagent_type: "general-purpose",
    });
  }, allowBash);
  const id = await otk.create();
  await otk.send(id, "begin");
  const child = () =>
    otk.of("sessions").flatMap(({ upsert = [] }) => upsert).find((
      { parentID },
    ) => parentID === id)?.id;
  await otk.until(child);
  // Its file appears with its first output.
  const live = otk.adapter.capabilities["sessions.live"]!;
  for (let tries = 0; tries < 50; tries++) {
    try {
      await live.hold!({ ids: [child()!] }, call());
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const shown = () => {
    const messages = new Map<string, MessageFact>();
    for (const row of otk.of("transcript")) {
      if (row.session !== child()) continue;
      for (
        const message of [
          ...row.snapshot?.messages ?? [],
          ...row.upsert?.messages ?? [],
        ]
      ) messages.set(message.id, message);
    }
    return [...messages.values()];
  };
  await otk.until(() => texts(shown()).at(-1)?.[1] === "Found it.");
  assertEquals(comparable(shown()), comparable(await otk.history(child()!)));
});

Deno.test("a turn shows its tokens and what it cost", async () => {
  await using otk = await realAdapter(() => say("Yes."));
  const id = await otk.create();
  for (const prompt of ["one", "two"]) {
    await otk.send(id, prompt);
    await otk.until(() => otk.ended(id));
  }
  const [first, , second] = await otk.history(id);
  const usage = async (turnID: string) =>
    (await otk.adapter.capabilities.usage!.get!({ id, turnID }, call())).calls;
  const [a] = await usage(first.id), [b] = await usage(second.id);
  assertEquals([a.tokens.input, a.tokens.output], [10, 5]);
  assert(a.cost && b.cost && Math.abs(a.cost - b.cost) < 1e-9);
});

Deno.test("a container without a sign-in stays connected and says what to do", async () => {
  await using otk = await realAdapter(() => say("Yes."));
  await Deno.writeTextFile(`${otk.place.home}/.claude/settings.json`, "{}");
  await otk.restart();
  const problem = () => otk.of("status").at(-1);
  const text = "Run claude auth login in this container.";
  await otk.until(() => problem()?.problem);
  assertEquals([problem()?.state, problem()?.problem?.text], [
    "connected",
    text,
  ]);
  const id = await otk.create();
  await otk.send(id, "hello");
  await otk.until(() => otk.ended(id));
  assertEquals([otk.activity(id)?.outcome, otk.activity(id)?.cause], [
    "error",
    text,
  ]);
});
