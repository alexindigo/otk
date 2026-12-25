// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { PlaceFiles } from "../files.ts";
import { encodeID } from "../ids.ts";
import { historyEntry, PromptRecall } from "../recall.ts";
import { ClaudeStore } from "../store.ts";
import { localPlace } from "./place.ts";

const one = "11111111-1111-4111-8111-111111111111";
const two = "22222222-2222-4222-8222-222222222222";
const signal = new AbortController().signal;
const at = (second: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const uuid = (n: number) => `${`${n}`.padStart(8, "0")}${one.slice(8)}`;
const user = (n: number, content: unknown, more = {}) => ({
  type: "user",
  uuid: uuid(n),
  timestamp: at(n),
  message: { role: "user", content },
  ...more,
});

async function setup(sessions: Record<string, unknown[]>) {
  const home = await Deno.makeTempDir();
  const folder = `${home}/.claude/projects/-work`;
  await Deno.mkdir(folder, { recursive: true });
  for (const [id, rows] of Object.entries(sessions)) {
    const path = `${folder}/${id}.jsonl`;
    await Deno.writeTextFile(
      path,
      rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    );
    const last = rows.findLast((row) =>
      (row as { timestamp?: string }).timestamp
    );
    const time = new Date((last as { timestamp: string }).timestamp);
    await Deno.utime(path, time, time);
  }
  const place = localPlace({ HOME: home, PATH: Deno.env.get("PATH")! });
  const store = new ClaudeStore(new PlaceFiles(place.process), {
    foldSessionSummary: (_previous, { sessionId }, _rows, options) => ({
      sessionId,
      mtime: options?.mtime ?? 0,
      data: {},
    }),
    listSessions: async (options) =>
      (await options!.sessionStore!.listSessionSummaries!("")).map((row) => ({
        sessionId: row.sessionId,
        lastModified: row.mtime,
        summary: "",
        cwd: "/work",
      })),
  });
  return {
    recall: new PromptRecall(store),
    searched: () =>
      place.inputs.filter(({ argv }) => argv[4] === "prompts").length,
    [Symbol.asyncDispose]: () => Deno.remove(home, { recursive: true }),
  };
}

Deno.test("prompts of all sessions of a folder are merged, newest first", async () => {
  await using claude = await setup({
    [one]: [user(1, "first"), user(5, "fifth"), user(6, "fifth")],
    [two]: [
      user(2, [{ type: "tool_result", tool_use_id: "t", content: "no" }]),
      user(3, "note", { isMeta: true }),
      user(3, "inside", { isSidechain: true }),
      user(3, "<task-notification>x", {
        origin: { kind: "task-notification" },
      }),
      user(3, [{ type: "text", text: "[Request interrupted by user]" }]),
      user(
        4,
        "<command-name>/cost</command-name><command-args></command-args>",
      ),
      {
        type: "attachment",
        uuid: uuid(8),
        timestamp: at(7),
        attachment: {
          type: "queued_command",
          commandMode: "prompt",
          prompt: "steered",
          source_uuid: uuid(7),
        },
      },
    ],
  });
  assertEquals(
    (await claude.recall.list("/work", signal)).map(({ input }) => input),
    ["steered", "fifth", "/cost", "first"],
  );
  assertEquals(await claude.recall.list("/elsewhere", signal), []);
});

Deno.test("enough recent prompts end the search", async () => {
  await using claude = await setup({
    [one]: Array.from({ length: 60 }, (_, n) => user(n + 100, `p${n}`)),
    [two]: [user(1, "old")],
  });
  const found = await claude.recall.list("/work", signal);
  assertEquals([found.length, found[0].input], [50, "p59"]);
  assertEquals(claude.searched(), 1);
});

Deno.test("a prompt is found behind much output, in pieces of any size", async () => {
  const noise = { type: "assistant", pad: "x".repeat(300_000) };
  await using claude = await setup({
    [one]: [
      user(1, "start"),
      ...Array(9).fill(noise),
      user(2, `long ${"y".repeat(1_500_000)}`),
      noise,
    ],
  });
  assertEquals(
    (await claude.recall.list("/work", signal)).map(({ input }) =>
      input.slice(0, 5)
    ),
    ["long ", "start"],
  );
});

Deno.test("attachments are listed without data and read by their ID alone", async () => {
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "AAECAw==" },
  };
  const note = {
    type: "document",
    title: "a.txt",
    source: { type: "text", media_type: "text/plain", data: "hé" },
  };
  await using claude = await setup({
    [one]: [user(1, [{ type: "text", text: "see" }, image, note])],
  });
  const [listed] = await claude.recall.list("/work", signal);
  assertEquals(
    listed.parts.map(({ name, mime, size }) => [name, mime, size]),
    [["Image", "image/png", 4], ["a.txt", "text/plain", 3]],
  );
  const entry = await claude.recall.entry(encodeID(one), uuid(1), signal);
  assertEquals(entry, listed);
  const read = (index: number) =>
    claude.recall.attachment({
      message: uuid(1),
      part: listed.parts[index].partID!,
    }, signal);
  assertEquals((await read(0)).dataBase64, "AAECAw==");
  assertEquals(
    new TextDecoder().decode(Uint8Array.fromBase64((await read(1)).dataBase64)),
    "hé",
  );
  assertEquals(
    await claude.recall.entry(encodeID(one), uuid(9), signal),
    undefined,
  );
  for (const part of ["x", `${one}:${uuid(1)}:7`, `${one}:${uuid(2)}:1`]) {
    await assertRejects(() =>
      claude.recall.attachment({ message: uuid(1), part }, signal)
    );
  }
});

Deno.test("an empty prompt is nothing to recall", () => {
  assertEquals(historyEntry(one, { uuid: uuid(1), content: " " }), undefined);
  assertEquals(historyEntry(one, { uuid: uuid(1), content: "a" })?.time, 0);
});
