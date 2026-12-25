// SPDX-License-Identifier: LGPL-3.0-only
/** Proof against the real codex binary, a scripted model and no login.
 *
 * deno run -A packages/harness-codex/tests/live/run.ts <empty directory>
 */
import { assert, assertEquals } from "@std/assert";
import type { MessageFact, SessionID, TranscriptReport } from "@otk/contract";
import { codexConfig, modelServer } from "./model-server.ts";
import { realAdapter, realPlace } from "./place.ts";

const root = Deno.args[0];
if (!root) throw new Error("Name an empty working directory");
const directory = `${root}/workspace`, codexHome = `${root}/codex`;
await Deno.mkdir(directory, { recursive: true });
await Deno.mkdir(codexHome);
const model = modelServer();
await Deno.writeTextFile(`${codexHome}/config.toml`, codexConfig(model.url));

const call = { signal: AbortSignal.timeout(180_000) };
const place = realPlace(codexHome);
const f = realAdapter();
const { capabilities: ports, messages, sessions } = f.adapter;
const prompt = ports.prompt!;
let count = 0;

async function step(name: string, work: () => Promise<void>) {
  await work();
  console.log(`ok   ${name}`);
}

function transcripts(id: SessionID): TranscriptReport[] {
  return f.observed.flatMap((event) =>
    event.kind === "transcript" && event.value.session === id
      ? [event.value]
      : []
  );
}

function ended(id: SessionID): number {
  return f.observed.filter((event) =>
    event.kind === "sessions" &&
    event.value.activity?.some((fact) =>
      fact.session === id && fact.state === "ended"
    )
  ).length;
}

async function send(
  id: SessionID,
  text: string,
  delivery?: "steer",
): Promise<string> {
  const correlation = `msg_${++count}`;
  const receipt = await prompt.send!({
    id,
    correlation,
    parts: [{ kind: "text", text }],
    ...(delivery && { delivery }),
  }, call);
  assertEquals(receipt, {
    correlation,
    message: correlation,
    state: "started",
  });
  return correlation;
}

async function turn(id: SessionID, text: string): Promise<string> {
  const before = ended(id), correlation = await send(id, text);
  await f.until(() => ended(id) > before);
  return correlation;
}

async function history(id: SessionID): Promise<MessageFact[]> {
  const items: MessageFact[] = [];
  let before: string | undefined;
  do {
    const page = await messages.list({ id, before }, call);
    items.unshift(...page.items);
    before = page.older;
  } while (before);
  return items;
}

function bodies(message?: MessageFact) {
  return message?.parts.map((part) => part.text ?? part.call?.output);
}

function streamed(id: SessionID, message: string): string {
  return transcripts(id).flatMap((report) => report.append ?? [])
    .filter((append) => append.message === message)
    .map((append) => append.text).join("|");
}

/** The last full body reported live for each message. */
function reported(id: SessionID): Map<string, MessageFact> {
  const last = new Map<string, MessageFact>();
  for (const report of transcripts(id)) {
    for (const message of report.upsert?.messages ?? []) {
      last.set(message.id, message);
    }
  }
  return last;
}

await f.adapter.start({ environment: place.environment, settings: {} }, call);
let id!: SessionID;
const workspace = { kind: "directory", path: directory };

await step(
  "create: a new session is listed before its first prompt",
  async () => {
    const { session } = await ports["sessions.create"]!.create!({
      workspace,
      idempotencyKey: "one",
    }, call);
    id = session.id;
    assertEquals(session.selection, {
      model: { provider: "scripted", model: "scripted-model" },
      variant: "medium",
    });
    await ports["sessions.live"]!.hold!({ ids: [id] }, call);
    assertEquals((await messages.list({ id }, call)).items, []);
    assertEquals(
      (await sessions.list({ workspace }, call)).items.map((item) => item.id),
      [id],
    );
  },
);

await step("stream text: deltas arrive separately and in order", async () => {
  const message = await turn(id, "say one two three");
  const reply = [...reported(id).values()].find((item) =>
    item.replyTo === message
  )!;
  assertEquals(streamed(id, reply.id), "one |two |three");
  assertEquals([bodies(reply), reply.terminal], [["one two three"], true]);
});

await step("stream reasoning: kept apart from the answer", async () => {
  await turn(id, "think about it");
  const reply = [...reported(id).values()].at(-1)!;
  assertEquals(reply.parts.map((part) => [part.kind, part.text]), [
    ["reasoning", "Weighing it up"],
    ["text", "about it"],
  ]);
});

await step("stream command output: shown while the command runs", async () => {
  await turn(
    id,
    "run for i in 1 2 3 4; do echo line $i; sleep 0.5; done; touch made",
  );
  const outputs = transcripts(id).flatMap((report) =>
    report.upsert?.parts ?? []
  ).flatMap(({ part }) =>
    part.call?.kind === "bash" && part.call.status === "running"
      ? [part.call.output]
      : []
  );
  assert(
    outputs.some((output) => output?.includes("line")),
    `No output while running: ${JSON.stringify(outputs)}`,
  );
  const done = [...reported(id).values()].at(-1)!.parts[0].call!;
  assertEquals([done.status, done.exitCode, done.output], [
    "completed",
    0,
    "line 1\nline 2\nline 3\nline 4\n",
  ]);
  await Deno.stat(`${directory}/made`);
});

await step("steer: a second prompt joins the running turn", async () => {
  const before = ended(id);
  const first = await send(id, "hold");
  await f.until(() =>
    transcripts(id).some((report) =>
      report.append?.some((append) => append.text === "Holding ")
    )
  );
  const second = await send(id, "say steered reply", "steer");
  model.release();
  await f.until(() => ended(id) > before);
  const rows = (await history(id)).slice(-3);
  assertEquals(rows.map((row) => row.replyTo ?? row.id), [
    first,
    second,
    second,
  ]);
  assertEquals(bodies(rows[2]), ["steered reply"]);
});

await step(
  "stop: the turn ends as interrupted, the session stays usable",
  async () => {
    const before = ended(id);
    const message = await send(id, "hold");
    await f.until(() =>
      transcripts(id).at(-1)?.append?.[0].text === "Holding "
    );
    await prompt.abort!({ id }, call);
    await f.until(() => ended(id) > before);
    model.release();
    const reply = [...reported(id).values()].at(-1)!;
    assertEquals([reply.replyTo, reply.interrupted, reply.terminal], [
      message,
      true,
      true,
    ]);
    await turn(id, "say still here");
  },
);

await step(
  "check: a sent prompt is found and an unknown one is absent",
  async () => {
    assertEquals(
      (await prompt.checkSubmission!({ id, correlation: "msg_1" }, call)).state,
      "present",
    );
    assertEquals(
      (await prompt.checkSubmission!({ id, correlation: "msg_x" }, call)).state,
      "absent",
    );
  },
);

await step(
  "restart: the same history returns, cut work reads as interrupted",
  async () => {
    const before = await history(id), endedBefore = ended(id);
    const cut = await send(id, "run echo started; sleep 60");
    await f.until(() =>
      transcripts(id).some((report) =>
        report.upsert?.parts?.some(({ part }) =>
          part.call?.command?.includes("sleep 60")
        )
      )
    );
    place.children.at(-1)!.kill("SIGKILL");
    await f.until(() => ended(id) > endedBefore);
    const after = await history(id);
    assertEquals(place.children.length, 2);
    assertEquals(after.slice(0, before.length), before);
    const [question, reply] = after.slice(before.length);
    assertEquals([question.id, reply.replyTo, reply.interrupted], [
      cut,
      cut,
      true,
    ]);
    const [listed] = (await sessions.list({ workspace }, call)).items;
    assertEquals([listed.id, listed.title, listed.activity?.state], [
      id,
      "say one two three",
      "idle",
    ]);
    await turn(id, "say back again");
    assertEquals(bodies((await history(id)).at(-1)), ["back again"]);
    assert(
      (await history(id)).every((message, index, all) =>
        !index || message.sourceOrder! > all[index - 1].sourceOrder!
      ),
    );
  },
);

await f.adapter.stop();
await model.stop();
console.log("PASS");
Deno.exit(0);
