// SPDX-License-Identifier: LGPL-3.0-only
/** Approvals, questions and plans of the real `claude` through the whole
 * adapter, started by path: see `real-live.ts`. */
import { assert, assertEquals } from "@std/assert";
import { bash, comparable, realAdapter, say, use } from "./adapter-real.ts";
import { call } from "./fixture.ts";

Deno.test("a command waits for its approval; a denial reaches the model", async () => {
  await using otk = await realAdapter(({ result, prompt }) =>
    result
      ? say(`Got ${result}`)
      : bash(`touch ${prompt.includes("two") ? "two" : "one"}`)
  );
  const id = await otk.create(),
    made = (name: string) =>
      Deno.stat(`${otk.place.project}/${name}`).then(() => true, () => false);
  await otk.send(id, "one");
  await otk.until(() => otk.pending(id).length);
  const [request] = otk.pending(id);
  assertEquals(request.detail, { kind: "bash", command: "touch one" });
  assertEquals([request.options?.[0].kind, request.options?.at(-1)?.kind], [
    "allow_once",
    "reject_once",
  ]);
  assertEquals(await made("one"), false);
  assertEquals(
    (await otk.adapter.capabilities.permissions!.list!({ id }, call())).items,
    [request],
  );
  await otk.reply(request.id, "allow");
  await otk.until(() => otk.ended(id));
  assertEquals([await made("one"), otk.pending(id)], [true, []]);
  await otk.send(id, "two");
  await otk.until(() => otk.pending(id).length);
  await otk.reply(otk.pending(id)[0].id, "deny", "Not this one");
  await otk.until(() => otk.ended(id));
  const live = await otk.history(id);
  assertEquals(await made("two"), false);
  assertEquals(live.at(-2)?.parts.at(-1)?.call?.status, "denied");
  assert(live.at(-1)?.parts[0].text?.includes("Not this one"));
  await otk.restart();
  assertEquals(comparable(await otk.history(id)), comparable(live));
});

Deno.test("a session grant holds for the session and is not saved", async () => {
  let count = 0;
  await using otk = await realAdapter(({ result }) =>
    result ? say("Done.") : use("Write", {
      file_path: `${otk.place.project}/file-${++count}`,
      content: "x",
    })
  );
  const id = await otk.create();
  await otk.send(id, "write");
  await otk.until(() => otk.pending(id).length);
  const [request] = otk.pending(id);
  const grant = request.options?.find(({ kind }) =>
    kind === "claude:allow_session"
  );
  assert(grant, JSON.stringify(request.options));
  await otk.reply(request.id, grant.id);
  await otk.until(() => otk.ended(id));
  await otk.send(id, "write again");
  await otk.until(() => otk.ended(id) || otk.pending(id).length);
  assertEquals(otk.pending(id), []);
  await otk.restart();
  await otk.send(id, "write once more");
  await otk.until(() => otk.pending(id).length);
});

Deno.test("a question is answered with a choice, and can be dismissed", async () => {
  const input = {
    questions: [{
      question: "Which one?",
      header: "Pick",
      multiSelect: false,
      options: [
        { label: "A", description: "first" },
        { label: "B", description: "second" },
      ],
    }],
  };
  await using otk = await realAdapter(({ result }) =>
    result ? say(`Got ${result}`) : use("AskUserQuestion", input)
  );
  const id = await otk.create(), { questions } = otk.adapter.capabilities;
  await otk.send(id, "ask");
  await otk.until(() => otk.pending(id).length);
  const [request] = otk.pending(id);
  assertEquals([request.kind, request.questions?.[0].text], [
    "question",
    "Which one?",
  ]);
  await questions!.answer!({ requestID: request.id, answers: [["B"]] }, call());
  await otk.until(() => otk.ended(id));
  const live = await otk.history(id);
  assertEquals(live[1].parts[0].call?.questions?.[0].answer, ["B"]);
  await otk.send(id, "ask again");
  await otk.until(() => otk.pending(id).length);
  await questions!.answer!({ requestID: otk.pending(id)[0].id }, call());
  await otk.until(() => otk.ended(id));
  const all = await otk.history(id);
  assert(all.at(-1)?.parts[0].text?.includes("dismissed"));
  await otk.restart();
  assertEquals(comparable(await otk.history(id)), comparable(all));
});

Deno.test("a plan is shown and accepted by hand; the mode comes from the user", async () => {
  await using otk = await realAdapter(({ result, request }) => {
    const path = /\/\S+\/plans\/[\w-]+\.md/.exec(JSON.stringify(request))?.[0];
    if (!result) {
      assert(path, "Claude Code is not in plan mode");
      return use("Write", { file_path: path, content: "# The plan\n1. Do it" });
    }
    return /approved|Got/.test(result)
      ? say("Starting.")
      : use("ExitPlanMode", {});
  }, { permissions: { defaultMode: "plan" } });
  const id = await otk.create();
  await otk.send(id, "plan it");
  await otk.until(() => otk.pending(id).length);
  const [request] = otk.pending(id);
  assertEquals(request.permissionKind, "ExitPlanMode");
  assertEquals(request.detail, {
    kind: "generic",
    summary: "# The plan\n1. Do it",
  });
  assert(!request.options?.some(({ kind }) => kind.startsWith("allow_")));
  await otk.reply(request.id, "accept");
  await otk.until(() => otk.ended(id));
  assertEquals((await otk.history(id)).at(-1)?.parts[0].text, "Starting.");
});

Deno.test("an ask ends with its process and does not come back", async () => {
  await using otk = await realAdapter(() => bash("touch one"));
  const id = await otk.create();
  await otk.send(id, "one");
  await otk.until(() => otk.pending(id).length);
  const [request] = otk.pending(id);
  await otk.restart();
  assertEquals(otk.pending(id), []);
  const last = (await otk.history(id)).at(-1);
  assertEquals([last?.interrupted, last?.parts.at(-1)?.call?.status], [
    true,
    "error",
  ]);
  const { permissions } = otk.adapter.capabilities;
  assertEquals((await permissions!.list!({ id }, call())).items, []);
  assert(await otk.reply(request.id, "allow").then(() => false, () => true));
});

Deno.test("a stop withdraws what is still asked", async () => {
  await using otk = await realAdapter(() => bash("touch one"));
  const id = await otk.create();
  await otk.send(id, "one");
  await otk.until(() => otk.pending(id).length);
  await otk.adapter.capabilities.prompt!.abort!({ id }, call());
  await otk.until(() => otk.ended(id) && !otk.pending(id).length);
  assertEquals(otk.activity(id)?.terminal?.outcome, "interrupted");
});
