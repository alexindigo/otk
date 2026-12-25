// SPDX-License-Identifier: LGPL-3.0-only
/** Live turns of the real `claude` through the whole adapter, started by path:
 * CI has no `claude`, and the SDK needs a permission the test lanes lack. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { bash, comparable, realAdapter, say, texts } from "./adapter-real.ts";
import { decodeID } from "../ids.ts";
import { call } from "./fixture.ts";

const allowBash = { permissions: { allow: ["Bash"] } };

Deno.test("a new session streams, runs a command, and reads the same after a restart", async () => {
  await using otk = await realAdapter(
    ({ result }) => result ? say("It printed hello.") : bash("echo hello"),
    allowBash,
  );
  const id = await otk.create();
  assertEquals(otk.started(), 0, "the first prompt starts it");
  const receipt = await otk.send(id, "say hello");
  assertEquals(receipt.state, "started");
  await otk.until(() => otk.ended(id));
  assertEquals(otk.activity(id)?.terminal?.outcome, "succeeded");
  const appended = otk.of("transcript").flatMap(({ append = [] }) => append);
  assert(appended.length >= 4, "text arrives in pieces");
  const live = await otk.history(id);
  assertEquals(texts(live), [
    ["user", "say hello"],
    ["assistant", "Working.", "hello"],
    ["assistant", "It printed hello."],
  ]);
  await otk.restart();
  assertEquals(comparable(await otk.history(id)), comparable(live));
  const [listed] = (await otk.adapter.sessions.list({}, call())).items;
  assertEquals([listed.id, listed.title], [id, "say hello"]);
});

Deno.test("a session goes on in the same process, and after a restart in a new one", async () => {
  await using otk = await realAdapter(({ prompt }) =>
    say(
      prompt.includes("second")
        ? "Two"
        : prompt.includes("third")
        ? "Three"
        : "One",
    )
  );
  const id = await otk.create();
  await otk.send(id, "first");
  await otk.until(() => otk.ended(id));
  await otk.send(id, "second");
  await otk.until(() => otk.ended(id));
  assertEquals(otk.started(), 1);
  await otk.restart();
  await otk.send(id, "third");
  await otk.until(() => otk.ended(id));
  assertEquals(otk.started(), 2);
  assertEquals(texts(await otk.history(id)), [
    ["user", "first"],
    ["assistant", "One"],
    ["user", "second"],
    ["assistant", "Two"],
    ["user", "third"],
    ["assistant", "Three"],
  ]);
  // The plain CLI goes on from what the adapter did.
  const { session } = decodeID(id);
  await otk.adapter.stop();
  await otk.place.plainClaude("-p", "a second time", "--resume", session);
  await otk.restart();
  assertEquals(texts(await otk.history(id)).slice(-2), [
    ["user", "a second time"],
    ["assistant", "Two"],
  ]);
});

Deno.test("a steer is read by the running turn and keeps its place", async () => {
  await using otk = await realAdapter(
    ({ result }) => result ? say("Did both.") : bash("sleep 1; echo done"),
    allowBash,
  );
  const id = await otk.create();
  await otk.send(id, "start");
  await otk.until(() =>
    otk.of("transcript").some(({ upsert }) =>
      upsert?.parts?.some(({ part }) => part.call?.status === "running")
    )
  );
  assertEquals((await otk.send(id, "not now")).state, "blocked");
  const steer = await otk.send(id, "and this", { delivery: "steer" });
  assertEquals(steer.state, "queued");
  await otk.until(() => otk.ended(id));
  const live = await otk.history(id);
  assertEquals(texts(live), [
    ["user", "start"],
    ["assistant", "Working.", "done"],
    ["user", "and this"],
    ["assistant", "Did both."],
  ]);
  await otk.restart();
  assertEquals(comparable(await otk.history(id)), comparable(live));
});

for (const during of ["text", "a command"]) {
  Deno.test(`a stop during ${during} ends the turn, and the session goes on`, async () => {
    const hold = Promise.withResolvers<void>();
    await using otk = await realAdapter(
      ({ prompt }) =>
        prompt.includes("again")
          ? say("Again.")
          : during === "text"
          ? { ...say("A long answer that never ends"), hold: hold.promise }
          : bash("sleep 30"),
      allowBash,
    );
    const id = await otk.create();
    await otk.send(id, "start");
    await otk.until(() =>
      otk.of("transcript").some(({ append, upsert }) =>
        during === "text"
          ? append?.length
          : upsert?.parts?.some(({ part }) => part.call?.status === "running")
      )
    );
    await otk.adapter.capabilities.prompt!.abort!({ id }, call());
    await otk.until(() => otk.ended(id));
    hold.resolve();
    assertEquals(otk.activity(id)?.terminal?.outcome, "interrupted");
    const live = await otk.history(id);
    assertEquals(live.at(-1)?.interrupted, true);
    assertEquals(live.length, 2);
    await otk.send(id, "again");
    await otk.until(() => otk.ended(id));
    const all = await otk.history(id);
    assertEquals(texts(all).at(-1), ["assistant", "Again."]);
    await otk.restart();
    assertEquals(comparable(await otk.history(id)), comparable(all));
  });
}

Deno.test("work in the background is shown and its end is told", async () => {
  await using otk = await realAdapter(
    ({ prompt, result }) =>
      prompt.includes("task-notification")
        ? say("It ended.")
        : result
        ? say("Started.")
        : {
          blocks: [{
            type: "tool_use",
            name: "Bash",
            input: {
              command: "sleep 1; echo x",
              description: "Slow",
              run_in_background: true,
            },
          }],
        },
    allowBash,
  );
  const id = await otk.create();
  await otk.send(id, "start");
  await otk.until(() => otk.ended(id));
  assertEquals(
    otk.activity(id)?.work?.items?.map(({ kind, title }) => [
      kind,
      title,
    ]),
    [["shell", "Slow"]],
  );
  await otk.until(() => otk.activity(id)?.state === "busy");
  await otk.until(() => otk.ended(id));
  assertEquals(otk.activity(id)?.work?.items, []);
  const live = await otk.history(id);
  assertEquals(texts(live).at(-1), ["assistant", "It ended."]);
  await otk.restart();
  assertEquals(comparable(await otk.history(id)), comparable(live));
});

Deno.test("a chosen model and effort are used; the list comes from Claude Code", async () => {
  await using otk = await realAdapter(() => say("Yes."));
  const { items } = await otk.adapter.capabilities["catalogs.session"]!.models!(
    { id: "" as never },
    call(),
  );
  const chosen = items.find(({ ref }) => ref.model === "sonnet");
  assert(chosen, "the list has sonnet");
  assert(chosen.variants?.includes("low"));
  const id = await otk.create();
  const selection = { model: chosen.ref, variant: "low" };
  await otk.send(id, "first", { selection });
  await otk.until(() => otk.ended(id));
  const asked = () => otk.model.requests.at(-1);
  assert(asked()?.model.includes("sonnet"), asked()?.model);
  assertEquals(asked()?.output_config?.effort, "low");
  await otk.send(id, "next", {
    selection: { model: { ...chosen.ref, model: "opus" }, variant: "high" },
  });
  await otk.until(() => otk.ended(id));
  assert(asked()?.model.includes("opus"), asked()?.model);
  assertEquals(asked()?.output_config?.effort, "high");
});

Deno.test("a title given at the start stays", async () => {
  await using otk = await realAdapter(() => say("Yes."));
  const id = await otk.create("Named before");
  await otk.send(id, "first");
  await otk.until(() => otk.ended(id));
  await otk.restart();
  const { session } = await otk.adapter.sessions.get({ id }, call());
  assertEquals(session.title, "Named before");
});

Deno.test("a sent prompt can be found again after a restart; an unsent one is absent", async () => {
  await using otk = await realAdapter(() => say("Yes."));
  const id = await otk.create(), correlation = "msg_known";
  await otk.send(id, "first", { correlation });
  await otk.until(() => otk.ended(id));
  await otk.restart();
  const { prompt } = otk.adapter.capabilities;
  const known = await prompt!.checkSubmission!({ id, correlation }, call());
  assertEquals([known.state, known.receipt?.state], ["present", "started"]);
  assertEquals(
    (await prompt!.checkSubmission!({ id, correlation: "msg_no" }, call()))
      .state,
    "absent",
  );
});

Deno.test("a container without claude refuses the prompt and says why", async () => {
  await using otk = await realAdapter(() => say("Yes."));
  const id = await otk.create();
  otk.place.placeEnv.PATH = "/usr/bin:/bin";
  const error = await assertRejects(() => otk.send(id, "first")) as {
    text?: string;
  };
  assertEquals(error.text, "claude is not installed here.");
});
