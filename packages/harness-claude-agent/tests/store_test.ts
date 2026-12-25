// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import type { SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { AdapterFailure } from "../failure.ts";
import { PlaceFiles } from "../files.ts";
import {
  ClaudeStore,
  entries,
  isAbsent,
  projectPrefix,
  type SessionFunctions,
} from "../store.ts";
import { localPlace } from "./place.ts";

const one = "11111111-1111-4111-8111-111111111111";
const two = "22222222-2222-4222-8222-222222222222";
const signal = new AbortController().signal;
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

/** Stands for the SDK: a summary is the list of titles it was given. */
const functions: Pick<
  SessionFunctions,
  "foldSessionSummary" | "listSessions"
> = {
  foldSessionSummary: (previous, { sessionId }, rows, options) => ({
    sessionId,
    mtime: options?.mtime ?? 0,
    data: {
      titles: [
        ...(previous?.data.titles as unknown[] ?? []),
        ...rows.map(({ title }) => title),
      ],
    },
  }),
  listSessions: async (options) =>
    (await options!.sessionStore!.listSessionSummaries!("")).map((row) => ({
      sessionId: row.sessionId,
      lastModified: row.mtime,
      summary: String(row.data.titles),
    })),
};

async function claudeHome() {
  const home = await Deno.makeTempDir();
  const folder = `${home}/.claude/projects/-work`;
  await Deno.mkdir(folder, { recursive: true });
  const place = localPlace({ HOME: home, PATH: Deno.env.get("PATH")! });
  const files = new PlaceFiles(place.process);
  return {
    home,
    folder,
    place,
    files,
    store: new ClaudeStore(files, functions),
    commands: () => place.inputs.map(({ argv }) => argv[4]),
    [Symbol.asyncDispose]: () => Deno.remove(home, { recursive: true }),
  };
}

Deno.test("a home without Claude Code has no sessions; an unreadable one fails", async () => {
  await using claude = await claudeHome();
  await Deno.remove(`${claude.home}/.claude`, { recursive: true });
  assertEquals(await claude.files.scan(signal), []);
  await Deno.mkdir(`${claude.home}/.claude`);
  await Deno.writeTextFile(`${claude.home}/.claude/projects`, "");
  await assertRejects(() => claude.files.scan(signal), AdapterFailure);
});

Deno.test("only regular session files directly in the Claude folder are used", async () => {
  await using claude = await claudeHome();
  await Deno.writeTextFile(`${claude.home}/secret`, line({ type: "secret" }));
  await Deno.symlink(`${claude.home}/secret`, `${claude.folder}/${one}.jsonl`);
  await Deno.mkdir(`${claude.home}/other`);
  await Deno.writeTextFile(`${claude.home}/other/${two}.jsonl`, "");
  await Deno.symlink(
    `${claude.home}/other`,
    `${claude.home}/.claude/projects/linked`,
  );
  await Deno.writeTextFile(`${claude.folder}/notes.jsonl`, "");
  assertEquals(await claude.files.scan(signal), []);
  for (
    const key of [
      { project: "-work", id: one },
      { project: "linked", id: two },
      { project: "..", id: two },
      { project: "-work", id: "x", subpath: "../../secret" },
    ]
  ) {
    await assertRejects(() => claude.files.load(key, undefined, signal));
    await assertRejects(() => claude.files.append(key, "{}\n", signal));
  }
  assertEquals(
    await Deno.readTextFile(`${claude.home}/secret`),
    line({ type: "secret" }),
  );
});

Deno.test("a linked Claude folder itself is followed", async () => {
  await using claude = await claudeHome();
  await Deno.writeTextFile(
    `${claude.folder}/${one}.jsonl`,
    line({ type: "a" }),
  );
  await Deno.rename(`${claude.home}/.claude`, `${claude.home}/dotfiles`);
  await Deno.symlink(`${claude.home}/dotfiles`, `${claude.home}/.claude`);
  assertEquals((await claude.files.scan(signal)).map(({ id }) => id), [one]);
});

Deno.test("CLAUDE_CONFIG_DIR of the container decides the folder", async () => {
  await using claude = await claudeHome();
  await Deno.rename(`${claude.home}/.claude`, `${claude.home}/elsewhere`);
  await Deno.writeTextFile(
    `${claude.home}/elsewhere/projects/-work/${one}.jsonl`,
    line({ type: "a" }),
  );
  const files = new PlaceFiles(
    localPlace({
      HOME: claude.home,
      PATH: Deno.env.get("PATH")!,
      CLAUDE_CONFIG_DIR: `${claude.home}/elsewhere`,
    }).process,
  );
  assertEquals((await files.scan(signal)).length, 1);
  assertEquals(await claude.files.scan(signal), []);
});

Deno.test("a transcript that grew is read from where it ended", async () => {
  await using claude = await claudeHome();
  const path = `${claude.folder}/${one}.jsonl`,
    key = { project: "-work", id: one };
  const kinds = async () =>
    (await claude.store.load(key, signal)).map(({ type }) => type);
  await Deno.writeTextFile(path, line({ type: "a" }));
  assertEquals(await kinds(), ["a"]);
  await Deno.writeTextFile(path, `${line({ type: "b" })}{"type":"c`, {
    append: true,
  });
  assertEquals(await kinds(), ["a", "b"]);
  await Deno.writeTextFile(path, `"}\n`, { append: true });
  assertEquals(await kinds(), ["a", "b", "c"]);
  const offsets = claude.place.inputs.map(({ argv }) =>
    JSON.parse(argv[5]).offset
  );
  const first = line({ type: "a" }).length;
  assertEquals(offsets, [undefined, first, first * 2]);
  // Rewritten in place: nothing of the old content may stay.
  await Deno.writeTextFile(path, line({ type: "x" }) + line({ type: "y" }));
  assertEquals(await kinds(), ["x", "y"]);
});

Deno.test("a list reads a bounded part of each file, and only changed files", async () => {
  await using claude = await claudeHome();
  const filler = line({ type: "text", title: "middle", pad: "x".repeat(1000) });
  const path = `${claude.folder}/${one}.jsonl`;
  await Deno.writeTextFile(
    path,
    line({ type: "t", title: "first" }) + filler.repeat(400) +
      line({ type: "t", title: "last" }),
  );
  await Deno.writeTextFile(
    `${claude.folder}/${two}.jsonl`,
    line({ type: "t", title: "small" }),
  );
  const list = async () => {
    const infos = await Array.fromAsync(
      claude.store.infos(await claude.store.scan(signal), signal),
    );
    return new Map(infos.map((row) => [row.sessionId, row.summary.split(",")]));
  };
  const listed = await list();
  assertEquals(listed.get(two), ["small"]);
  const titles = listed.get(one)!;
  assertEquals([titles[0], titles.at(-1)], ["first", "last"]);
  assert(titles.length < 200, "the middle of a large file is not read");
  await list();
  assertEquals(claude.commands(), ["scan", "summaries", "scan"]);
  await Deno.writeTextFile(path, line({ type: "t", title: "new" }), {
    append: true,
  });
  assertEquals((await list()).get(one)?.slice(-2), ["last", "new"]);
  assertEquals((await list()).get(one)?.length, titles.length + 1);
  const asked = JSON.parse(claude.place.inputs[4].argv[5]).files;
  assertEquals(asked.map(({ id }: { id: string }) => id), [one]);
});

Deno.test("the store appends, creates and deletes only complete files", async () => {
  await using claude = await claudeHome();
  const store = claude.store.sessionStore("-work", signal);
  const key = { projectKey: "ignored", sessionId: one };
  const row = (type: string): SessionStoreEntry => ({ type, text: "é" });
  assertEquals(await store.load(key), null);
  await store.append(key, [row("a"), row("b")]);
  await store.append(key, [row("c")]);
  assertEquals(await store.load(key), [row("a"), row("b"), row("c")]);
  assertEquals(
    [...Deno.readDirSync(claude.folder)].map(({ name }) => name),
    [`${one}.jsonl`],
  );
  const agents = `${claude.folder}/${one}/subagents`;
  await Deno.mkdir(agents, { recursive: true });
  await Deno.writeTextFile(`${agents}/agent-a1.jsonl`, line(row("sub")));
  await Deno.writeTextFile(
    `${agents}/agent-a1.meta.json`,
    JSON.stringify({ agentType: "Explore" }),
  );
  assertEquals(await store.listSubkeys(key), ["subagents/agent-a1"]);
  assertEquals(await store.load({ ...key, subpath: "subagents/agent-a1" }), [
    row("sub"),
    { type: "agent_metadata", agentType: "Explore" },
  ]);
  await store.delete(key);
  assertEquals([...Deno.readDirSync(claude.folder)], []);
  const error = await assertRejects(() => store.delete(key));
  assert(isAbsent(error));
});

Deno.test("an answer that was cut off is a failure, not an empty result", async () => {
  await using claude = await claudeHome();
  const { process } = claude.place;
  const cut = (text: string) =>
    new PlaceFiles({
      run: process.run,
      output: () =>
        Promise.resolve({
          stdout: new Response(text).body!,
          stderr: new Response("").body!,
        }),
    });
  for (const text of ["", '{"rows":[],"bytes":4}\nab']) {
    const error = await assertRejects(
      () => cut(text).scan(signal),
      AdapterFailure,
    );
    assertEquals(error.outcome, "unavailable");
  }
  const error = await assertRejects(
    () => cut("").append({ project: "-work", id: one }, "{}\n", signal),
    AdapterFailure,
  );
  assertEquals(error.outcome, "unknown");
});

Deno.test("cut lines are skipped and folder names only narrow a search", () => {
  assertEquals(entries('ut"}\n{"type":"a"}\n{"no":1}\n{"ty').length, 1);
  assertStringIncludes("-home-me-my-app--wt", projectPrefix("/home/me/my.app"));
});
