// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAdapter } from "../adapter.ts";
import { encodeID } from "../ids.ts";
import type { SdkFunctions } from "../sdk.ts";
import type { SessionFunctions } from "../store.ts";
import { call, environment, recordingContext } from "./fixture.ts";
import { localPlace } from "./place.ts";

const native = "11111111-1111-4111-8111-111111111111";
const id = encodeID(native), child = encodeID(native, "a1");
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

/** The SDK's session functions, reduced to what these tests store. */
const functions = {
  foldSessionSummary: (previous, { sessionId }, rows, options) => ({
    sessionId,
    mtime: options?.mtime ?? 0,
    data: { ...previous?.data, ...rows.find(({ type }) => type === "info") },
  }),
  listSessions: async (options) =>
    (await options!.sessionStore!.listSessionSummaries!("")).map((row) => ({
      sessionId: row.sessionId,
      lastModified: row.mtime,
      summary: String(row.data.title),
      cwd: String(row.data.cwd),
    })),
  getSessionMessages: async (sessionId, options) =>
    messages(
      await options!.sessionStore!.load({ projectKey: "", sessionId }),
    ),
  getSubagentMessages: async (sessionId, agent, options) =>
    messages(
      await options!.sessionStore!.load({
        projectKey: "",
        sessionId,
        subpath: `subagents/agent-${agent}`,
      }),
    ),
} as SdkFunctions;

function messages(entries: SessionStoreEntry[] | null) {
  return (entries ?? []).filter(({ type }) =>
    ["user", "assistant", "system"].includes(type)
  ) as unknown as Awaited<ReturnType<SessionFunctions["getSessionMessages"]>>;
}

async function setup() {
  const home = await Deno.makeTempDir();
  const folder = `${home}/.claude/projects/-work`;
  await Deno.mkdir(`${folder}/${native}/subagents`, { recursive: true });
  const task = {
    type: "tool_use",
    id: "task",
    name: "Agent",
    input: { description: "Look" },
  };
  await Deno.writeTextFile(
    `${folder}/${native}.jsonl`,
    [
      { type: "info", title: "Work", cwd: "/work" },
      { type: "user", uuid: "u", message: { content: "go" } },
      { type: "assistant", uuid: "a", message: { id: "m", content: [task] } },
      { type: "system", subtype: "compact_boundary", uuid: "c" },
    ].map(line).join(""),
  );
  const agent = `${folder}/${native}/subagents/agent-a1`;
  await Deno.writeTextFile(
    `${agent}.jsonl`,
    line({ type: "user", uuid: "s", message: { content: "look" } }),
  );
  await Deno.writeTextFile(
    `${agent}.meta.json`,
    line({ toolUseId: "task", description: "Look around" }),
  );
  // No `claude` here: whatever these reads do, they do without it.
  const place = localPlace({ HOME: home, PATH: "/usr/bin:/bin" });
  const recording = recordingContext();
  const adapter = new ClaudeAdapter(
    recording.context,
    () => Promise.resolve(functions),
  );
  await adapter.start(
    { environment: environment(place.process), settings: {} },
  );
  return {
    ...recording,
    adapter,
    place,
    [Symbol.asyncDispose]: async () => {
      await adapter.stop();
      await Deno.remove(home, { recursive: true });
    },
  };
}

Deno.test("starting reports a connected instance and reads nothing", async () => {
  await using claude = await setup();
  assertEquals(claude.reports.map(([name]) => name), [
    "open",
    "status",
    "projects",
    "sessions",
  ]);
  assertEquals(claude.of("status")[0].state, "connected");
  assertEquals(claude.place.inputs, []);
});

Deno.test("sessions, their subagents and messages are read from files only", async () => {
  await using claude = await setup();
  const { sessions, messages } = claude.adapter;
  const listed = await sessions.list({}, call());
  assertEquals(listed.items.map(({ id, title }) => [id, title]), [[
    id,
    "Work",
  ]]);
  const children = (await sessions.children({ id }, call())).items;
  assertEquals(
    children.map(({ id, parentID, title }) => [id, parentID, title]),
    [
      [child, id, "Look around"],
    ],
  );
  assertEquals(
    (await sessions.identities({ ids: [child, id, "x" as never] }, call()))
      .items.map(({ id }) => id),
    [id, child],
  );
  const page = await messages.list({ id }, call());
  assertEquals(page.items.map(({ id, role }) => [id, role]), [
    ["u", "user"],
    ["m", "assistant"],
    ["c", "context"],
  ]);
  assertEquals(page.items[1].parts[0].call?.childSessionID, child);
  assertEquals(
    (await messages.list({ id: child }, call())).items.map(({ id }) => id),
    ["s"],
  );
  assertEquals(
    (await messages.get!({ id, messageID: "m" }, call())).message?.id,
    "m",
  );
  assertEquals(
    new Set(claude.place.inputs.map(({ argv }) => argv[0])),
    new Set(["python3"]),
  );
});

Deno.test("a session that does not exist is reported absent", async () => {
  await using claude = await setup();
  const missing = encodeID("22222222-2222-4222-8222-222222222222");
  for (
    const read of [
      () => claude.adapter.sessions.get({ id: missing }, call()),
      () => claude.adapter.messages.list({ id: missing }, call()),
    ]
  ) {
    const error = await assertRejects(read) as { facts?: unknown };
    assertEquals(error.facts, { sessionAbsent: true });
  }
});

Deno.test("holding a session publishes it and its whole transcript once", async () => {
  await using claude = await setup();
  const live = claude.adapter.capabilities["sessions.live"]!;
  await live.hold!({ ids: [id] }, call());
  await live.hold!({ ids: [id] }, call());
  assertEquals(
    claude.of("transcript").map(({ session, snapshot }) => [
      session,
      snapshot?.complete,
      snapshot?.messages.length,
    ]),
    [[id, true, 3]],
  );
  assertEquals(
    claude.of("sessions").at(-1)?.upsert?.[0].activity?.state,
    "idle",
  );
});

Deno.test("after a stop reads are unavailable and the stream is closed", async () => {
  await using claude = await setup();
  await claude.adapter.stop();
  assertEquals(claude.of("close"), [{ stream: "stream-1" }]);
  const error = await assertRejects(() =>
    claude.adapter.sessions.list({}, call())
  ) as { outcome?: string };
  assertEquals(error.outcome, "unavailable");
});
