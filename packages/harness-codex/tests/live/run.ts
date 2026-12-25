// SPDX-License-Identifier: LGPL-3.0-only
/** Proof against the real codex binary, a scripted model and no login.
 *
 * deno run -A packages/harness-codex/tests/live/run.ts <empty directory>
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  MessageFact,
  RequestFact,
  SessionID,
  TranscriptReport,
} from "@otk/contract";
import { handshake } from "../../profile.ts";
import { CodexError, CodexPeer } from "../../rpc.ts";
import { codexConfig, modelServer } from "./model-server.ts";
import { realAdapter, realPlace } from "./place.ts";

const root = Deno.args[0];
if (!root) throw new Error("Name an empty working directory");
const directory = `${root}/workspace`, codexHome = `${root}/codex`;
await Deno.mkdir(directory, { recursive: true });
await Deno.mkdir(codexHome);
const model = modelServer();
await Deno.writeTextFile(
  `${codexHome}/config.toml`,
  codexConfig(model.url, "features.default_mode_request_user_input = true"),
);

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

/** The tool call of the last reply, once its turn has ended. */
async function decided(
  text: string,
  decide: (request: RequestFact) => Promise<unknown>,
) {
  const before = ended(id), seen = requests().length;
  await send(id, text);
  await f.until(() => requests().length > seen);
  const request = requests().at(-1)!;
  const kind = request.kind === "question" ? "questions" : "permissions";
  assertEquals((await ports[kind]!.list!({ id }, call)).items, [request]);
  await decide(request);
  await f.until(() => ended(id) > before);
  assertEquals((await ports[kind]!.list!({ id }, call)).items, []);
  return { request, reply: (await history(id)).at(-1)! };
}

function requests(): RequestFact[] {
  return f.observed.flatMap((event) =>
    event.kind === "requests" ? event.value.upsert ?? [] : []
  );
}

const choose = (optionId: string) => ({ id: requestID }: RequestFact) =>
  ports.permissions!.reply!({ requestID, optionId }, call);

async function exists(path: string): Promise<boolean> {
  return await Deno.stat(path).then(() => true, () => false);
}

await step("approve: the command runs only after the answer", async () => {
  const path = `${root}/approved`;
  const { request, reply } = await decided(
    `escalate touch ${path}`,
    async (request) => {
      assertEquals(await exists(path), false);
      await choose("accept")(request);
    },
  );
  console.log(`     offered: ${JSON.stringify(request.options)}`);
  assertEquals(request.detail, {
    kind: "bash",
    command: request.patterns![0],
    cwd: directory,
  });
  assertEquals([reply.parts[0].call?.status, await exists(path)], [
    "completed",
    true,
  ]);
});

await step("deny: the command does not run", async () => {
  const path = `${root}/denied`;
  const { reply } = await decided(`escalate touch ${path}`, choose("cancel"));
  assertEquals([reply.interrupted, await exists(path)], [true, false]);
  await turn(id, "say after the denial");
});

await step("file change: approved and declined with its patch", async () => {
  for (const [option, there] of [["accept", true], ["decline", false]]) {
    const path = `${root}/patched-${option}`;
    const { request } = await decided(`patch ${path}`, choose(String(option)));
    const { detail } = request;
    assertEquals(
      detail?.kind === "edit" && detail.files.map((file) => file.path),
      [path],
    );
    assertEquals(await exists(path), there);
  }
});

await step("question: the answer reaches the model", async () => {
  const { request } = await decided(
    "ask Which color?",
    ({ id: requestID }) =>
      ports.questions!.answer!({ requestID, answers: [["Blue"]] }, call),
  );
  assertEquals(request.questions?.[0].options.map((row) => row.label), [
    "Red",
    "Blue",
  ]);
  const output = model.requests.at(-1)!.input.at(-1)!.output;
  assert(JSON.stringify(output).includes("Blue"), JSON.stringify(output));
});

await step("stop: a stopped turn takes its approval with it", async () => {
  const seen = requests().length, before = ended(id);
  await send(id, `escalate touch ${root}/stopped`);
  await f.until(() => requests().length > seen);
  await prompt.abort!({ id }, call);
  await f.until(() => ended(id) > before);
  assertEquals((await ports.permissions!.list!({ id }, call)).items, []);
});

if (await exists("/etc/codex/requirements.toml")) {
  await step("human-only: OTK cannot answer it by itself", async () => {
    const { request, reply } = await decided("run uname -a", choose("accept"));
    assertEquals(request.options?.map((option) => option.kind), [
      "codex.accept-once",
      "reject_once",
      "reject_once",
    ]);
    assertEquals(reply.parts[0].call?.status, "completed");
  });
} else console.log("skip human-only: no managed requirements here");

await step("recall: earlier prompts, a steer and an image return", async () => {
  const pixel =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const before = ended(id);
  await prompt.send!({
    id,
    correlation: "picture",
    parts: [{ kind: "text", text: "say seen" }, {
      kind: "file",
      source: "upload",
      name: "a.png",
      mime: "image/png",
      dataBase64: pixel,
    }],
  }, call);
  await f.until(() => ended(id) > before);
  const history = ports.history!;
  const { items } = await history.list!({ workspace }, call);
  const inputs = items.map((item) => item.input);
  assertEquals(inputs[0], "say seen");
  assertEquals(inputs.at(-1), "say one two three");
  assert(inputs.includes("say steered reply"), inputs.join("; "));
  assert(items.every((item, at) => !at || item.time <= items[at - 1].time));
  const [, image] = items[0].parts;
  assertEquals([image.source, image.mime, image.size], [
    "history",
    "image/png",
    70,
  ]);
  const ref = { message: image.messageID!, part: image.partID! };
  assertEquals(
    (await history.attachment!({ ref }, call)).attachment.dataBase64,
    pixel,
  );
  assertEquals(
    (await history.entry!({ id, message: "picture" }, call)).entry,
    items[0],
  );
  const again = ended(id);
  await prompt.send!({
    id,
    correlation: "again",
    parts: [{ kind: "text", text: "say again" }, {
      kind: "file",
      source: "history",
      ...ref,
    }],
  }, call);
  await f.until(() => ended(id) > again);
  assertEquals(
    JSON.stringify(model.requests.at(-1)!.input).split(pixel).length - 1,
    2,
  );
});

await step("recall: threads in the older format take part", async () => {
  // OTK makes no such threads, but an existing installation has them.
  const child = await place.pipe({
    argv: ["codex", "app-server"],
  }, call);
  const settled = Promise.withResolvers<void>();
  const peer = new CodexPeer(child.stdout, child.stdin, {
    notification: (method) => {
      if (method === "turn/completed") settled.resolve();
    },
    request: () => Promise.reject(new CodexError(-32601)),
    dropped() {},
  });
  await handshake(peer, call.signal);
  const old = `${root}/older`;
  await Deno.mkdir(old);
  const { thread } = await peer.call("thread/start", {
    cwd: old,
    historyMode: "legacy",
  }) as { thread: { id: string } };
  await peer.call("turn/start", {
    threadId: thread.id,
    input: [
      { type: "text", text: "say old", text_elements: [] },
      { type: "image", url: "data:image/png;base64,AAAA" },
    ],
  });
  await settled.promise;
  await peer.close();
  place.children.splice(1);
  const { items } = await ports.history!.list!({
    workspace: { kind: "directory", path: old },
  }, call);
  assertEquals(items.map((item) => [item.input, item.parts[1]?.size]), [
    ["say old", 3],
  ]);
});

const actions = ports["sessions.actions"]!;

function listed(archived: boolean): Promise<SessionID[]> {
  return sessions.list({ workspace }, call).then(({ items }) =>
    items.filter((item) => item.archived === archived).map((item) => item.id)
  );
}

await step("rename: Codex keeps the new title", async () => {
  await actions.rename!({ id, title: "Renamed here" }, call);
  assertEquals(
    (await sessions.get({ id }, call)).session.title,
    "Renamed here",
  );
});

let forked!: SessionID;
await step("fork: the copy ends at the chosen turn", async () => {
  const all = await history(id);
  const end = all.findIndex((row) => row.replyTo === "msg_2");
  const { session } = await actions.fork!({ id, through: all[end].id }, call);
  forked = session.id;
  const copy = await history(forked);
  assertEquals(copy.map(bodies), all.slice(0, end + 1).map(bodies));
  await turn(forked, "say only in the fork");
  assertEquals((await history(forked)).length, copy.length + 2);
  assertEquals(await history(id), all);
  const inside = all.find((row) => row.role === "user")!.id;
  await assertRejects(() => actions.fork!({ id, through: inside }, call));
});

await step("compact: shown as a turn, history stays readable", async () => {
  const before = await history(id), endedBefore = ended(id);
  await actions.compact!({ id, model: { model: "scripted-model" } }, call);
  await f.until(() => ended(id) > endedBefore);
  const after = await history(id);
  assertEquals(after.slice(0, before.length), before);
  const [boundary, ...more] = after.slice(before.length);
  assertEquals([boundary.role, boundary.origin, more], [
    "context",
    "compaction",
    [],
  ]);
  await turn(id, "say after compacting");
});

await step("archive: listed as archived, and back", async () => {
  await actions.archive!({ id: forked, archived: true }, call);
  assertEquals(await listed(true), [forked]);
  await assertRejects(() => send(forked, "say no"), Error, "Unarchive");
  await actions.archive!({ id: forked, archived: false }, call);
  assertEquals(await listed(true), []);
  await turn(forked, "say yes");
});

await step("delete: refused while a fork needs it, then gone", async () => {
  await assertRejects(() => actions.remove!({ id }, call), Error, "fork first");
  assert((await listed(false)).includes(id));
  await actions.remove!({ id: forked }, call);
  assertEquals((await listed(false)).includes(forked), false);
  await assertRejects(() => messages.list({ id: forked }, call));
});

await step("models: the configured model leads Codex's own list", async () => {
  const configured = { provider: "scripted", model: "scripted-model" };
  const { items, defaults, defaultVariant } = await ports["catalogs.session"]!
    .models!({ id }, call);
  assertEquals([items[0].ref, defaults, defaultVariant], [
    configured,
    [{ model: configured }],
    "medium",
  ]);
  assert(items.length > 1 && items[1].variants!.includes("high"));
  const { values } = await ports["catalogs.directory"]!.watch!(
    { workspace },
    call,
  );
  assertEquals([values.models?.state, values.models?.value?.defaults], [
    "ready",
    [{ model: configured }],
  ]);
  const before = ended(id), correlation = "effort";
  await prompt.send!({
    id,
    correlation,
    parts: [{ kind: "text", text: "say harder" }],
    selection: { variant: "high" },
  }, call);
  await f.until(() => ended(id) > before);
  const { model: used, reasoning } = model.requests.at(-1)!;
  assertEquals([used, reasoning?.effort], ["scripted-model", "high"]);
});

await step(
  "account: signed out is shown, a later login is noticed",
  async () => {
    assertEquals((await ports.providers!.list!({}, call)).items, []);
    const home = `${root}/signed-out`;
    await Deno.mkdir(home);
    const other = realAdapter();
    await other.adapter.start({
      environment: realPlace(home).environment,
      settings: {},
    }, call);
    const { providers } = other.adapter.capabilities;
    const read = async () => (await providers!.list!({}, call)).items[0];
    const [out] = (await read()).methods;
    assertEquals([out.source?.state, out.source?.reason], [
      "signed-out",
      "Run codex login in this container.",
    ]);
    const start = () =>
      providers!.start!({
        integrationID: "openai",
        kind: "external",
        methodID: "codex-login",
      }, call);
    await assertRejects(start, Error, "Run codex login");
    assertEquals(other.states().at(-1), "connected");
    // A made-up key: this proves the account view, not OpenAI access.
    const login = new Deno.Command("codex", {
      args: ["login", "--with-api-key"],
      env: { CODEX_HOME: home },
      stdin: "piped",
      stdout: "null",
      stderr: "null",
    }).spawn();
    await new Blob(["sk-made-up"]).stream().pipeTo(login.stdin);
    assertEquals((await login.status).code, 0);
    await start();
    const { methods, connections } = await read();
    assertEquals([methods[0].source?.state, connections[0].label], [
      "signed-in",
      "API key",
    ]);
    assert(!JSON.stringify(other.observed).includes("sk-made-up"));
    await other.adapter.stop();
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
    const asking = await ports["sessions.create"]!.create!({
      workspace,
      idempotencyKey: "two",
    }, call);
    const seen = requests().length;
    await send(asking.session.id, `escalate touch ${root}/orphaned`);
    await f.until(() => requests().length > seen);
    place.children.at(-1)!.kill("SIGKILL");
    await f.until(() => ended(id) > endedBefore);
    const after = await history(id);
    assertEquals(place.children.length, 2);
    // The new child knows nothing of the old approval, so it is withdrawn.
    assertEquals(
      (await ports.permissions!.list!({ id: asking.session.id }, call)).items,
      [],
    );
    assertEquals(after.slice(0, before.length), before);
    const [question, reply] = after.slice(before.length);
    assertEquals([question.id, reply.replyTo, reply.interrupted], [
      cut,
      cut,
      true,
    ]);
    const listed = (await sessions.list({ workspace }, call)).items.find((
      item,
    ) => item.id === id)!;
    assertEquals([listed.id, listed.title, listed.activity?.state], [
      id,
      "Renamed here",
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
