// SPDX-License-Identifier: LGPL-3.0-only
/** Sessions of the real `claude`, read through the real Agent SDK. Started by
 * path: CI has no `claude`, and the SDK needs a permission OTK's test lanes do
 * not have. */
import { assert, assertEquals } from "@std/assert";
import type { SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { PlaceFiles } from "../files.ts";
import { ClaudeHistory } from "../history.ts";
import { encodeID } from "../ids.ts";
import { loadSdk } from "../sdk.ts";
import { ClaudeStore, summaryLimits } from "../store.ts";
import { lastToolResult, modelServer } from "./model-server.ts";
import { realPlace } from "./place-real.ts";

const signal = new AbortController().signal;

Deno.test("a session of the plain CLI is listed and read as it happened", async () => {
  await using model = modelServer((request) =>
    lastToolResult(request)
      ? { blocks: [{ type: "text", text: "It says hello." }] }
      : {
        blocks: [
          { type: "text", text: "Looking." },
          {
            type: "tool_use",
            name: "Bash",
            input: { command: "echo hello", description: "Greet" },
          },
        ],
      }
  );
  await using place = await realPlace(model.url);
  const session = crypto.randomUUID();
  await place.plainClaude(
    "-p",
    "say hello",
    "--session-id",
    session,
    "--allowedTools",
    "Bash",
  );
  const sdk = await loadSdk();
  const store = new ClaudeStore(new PlaceFiles(place.process), sdk);
  const history = new ClaudeHistory(store, sdk);
  const workspace = { kind: "directory", path: place.project };
  const { items } = await history.list({ workspace }, [], signal);
  assertEquals(
    items.map(({ id, title, workspace }) => [id, title, workspace]),
    [
      [encodeID(session), "say hello", workspace],
    ],
  );
  assertEquals(
    (await history.list(
      {
        workspace: { kind: "directory", path: "/elsewhere" },
      },
      [],
      signal,
    )).items,
    [],
  );
  const messages = (await history.conversation(items[0].id, signal)).messages;
  assertEquals(
    messages.map(({ role, parts, terminal }) => [
      role,
      terminal,
      parts.map((part) => part.text ?? part.call?.output),
    ]),
    [
      ["user", undefined, ["say hello"]],
      ["assistant", true, ["Looking.", "hello"]],
      ["assistant", true, ["It says hello."]],
    ],
  );
  assertEquals(messages[1].parts[1].call?.command, "echo hello");
  // A second read of an unchanged file gives the same conversation.
  assertEquals(
    (await history.conversation(items[0].id, signal)).messages,
    messages,
  );
});

Deno.test("the bounded list equals a full read of the same files", async () => {
  await using model = modelServer(() => ({
    blocks: [{ type: "text", text: "Fine." }],
  }));
  await using place = await realPlace(model.url);
  const real = crypto.randomUUID();
  await place.plainClaude("-p", "a first question", "--session-id", real);
  await place.plainClaude("-p", "a second question", "--resume", real);
  const sdk = await loadSdk();
  const files = new PlaceFiles(place.process);
  const [{ project }] = await files.scan(signal);
  const folder = `${place.home}/.claude/projects/${project}`;
  const lines = (await Deno.readTextFile(`${folder}/${real}.jsonl`)).trimEnd()
    .split("\n").map((line): SessionStoreEntry => JSON.parse(line));
  // The same real entries, stretched beyond what a bounded read covers.
  const filler = lines.filter(({ type }) =>
    type !== "last-prompt" && type !== "custom-title"
  );
  const long: SessionStoreEntry[] = [...lines.slice(0, 8)];
  while (JSON.stringify(long).length < summaryLimits.limit * 6) {
    long.push(...filler);
  }
  const title = { type: "custom-title", customTitle: "Named by hand" };
  const sidechain = lines.map((entry) => ({ ...entry, isSidechain: true }));
  const huge = lines.map((entry) =>
    entry.type === "user"
      ? { ...entry, message: { role: "user", content: "long ".repeat(40_000) } }
      : entry
  );
  const variants: SessionStoreEntry[][] = [
    [...long, ...lines.slice(8)],
    [...lines, title, ...lines.slice(-2)],
    [...long, title, ...lines.slice(-4)],
    sidechain,
    huge,
  ];
  for (const variant of variants) {
    const id = crypto.randomUUID();
    await Deno.writeTextFile(
      `${folder}/${id}.jsonl`,
      variant.map((entry) => `${JSON.stringify({ ...entry, sessionId: id })}\n`)
        .join(""),
    );
  }
  const store = new ClaudeStore(files, sdk);
  const scanned = await store.scan(signal);
  assertEquals(scanned.length, variants.length + 1);
  const bounded = await Array.fromAsync(store.infos(scanned, signal));
  const access = store.sessionStore(project, signal);
  const full = await sdk.listSessions({
    dir: place.project,
    sessionStore: {
      ...access,
      listSessions: () =>
        Promise.resolve(
          scanned.map(({ id, mtime }) => ({ sessionId: id, mtime })),
        ),
    },
  });
  // The SDK gives the size and the archive state on one of its two paths only.
  const order = (rows: typeof full) =>
    rows.map(({ fileSize: _, archived: __, ...row }) => row).sort((a, b) =>
      a.sessionId < b.sessionId ? -1 : 1
    );
  assertEquals(order(bounded), order(full));
  assert(full.some(({ customTitle }) => customTitle === "Named by hand"));
  assert(full.length < scanned.length, "a sidechain is not a session");
});
