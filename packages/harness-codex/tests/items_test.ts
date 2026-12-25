// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { fileChange, fileChanges, unifiedHunks } from "../diff.ts";
import {
  boundedOutput,
  itemEntry,
  itemParts,
  shownCommand,
  userParts,
} from "../items.ts";

function parts(item: Record<string, unknown>, closed = false) {
  return itemParts("t1", itemEntry({ id: "i1", ...item })!, closed);
}

Deno.test("a changed file keeps its line numbers, and text after the hunks is ignored", () => {
  const diff = "@@ -2,2 +2,3 @@ fn\n a\n-b\n+c\n+d\n\n\nMoved to: new.ts";
  const change = fileChange({
    path: "old.ts",
    kind: { type: "update", move_path: "new.ts" },
    diff,
  });
  assertEquals(
    [change.path, change.oldPath, change.status],
    ["new.ts", "old.ts", "moved"],
  );
  assertEquals([change.additions, change.deletions], [2, 1]);
  assertEquals(change.hunks[0].lines, [
    { kind: "context", text: "a", oldNo: 2, newNo: 2 },
    { kind: "del", text: "b", oldNo: 3 },
    { kind: "add", text: "c", newNo: 3 },
    { kind: "add", text: "d", newNo: 4 },
  ]);
  assertEquals(unifiedHunks("not a diff"), []);
});

Deno.test("added and deleted files count their whole content", () => {
  const changes = fileChanges([
    { path: "a", kind: { type: "add" }, diff: "one\ntwo\n" },
    { path: "b", kind: { type: "delete" }, diff: "gone\n" },
    { path: "c", kind: { type: "add" }, diff: "" },
  ]);
  assertEquals(
    changes.map(({ status, additions, deletions }) => [
      status,
      additions,
      deletions,
    ]),
    [["added", 2, 0], ["deleted", 0, 1], ["added", 0, 0]],
  );
});

Deno.test("the shell wrapper is removed only when the command is certain", () => {
  assertEquals(
    shownCommand("/bin/bash -lc 'touch made; ls'"),
    "touch made; ls",
  );
  assertEquals(
    shownCommand(`bash -lc "echo \\"it's\\" \\$HOME"`),
    `echo "it's" $HOME`,
  );
  assertEquals(shownCommand("zsh -lc ls"), "ls");
  const joined = `bash -lc 'a'"'"'b'`;
  assertEquals(shownCommand(joined), joined);
  assertEquals(shownCommand("ls -la"), "ls -la");
});

Deno.test("long output keeps its end and says it was cut", () => {
  assertEquals(boundedOutput("short"), { output: "short" });
  assertEquals(boundedOutput("abcdef", 4), {
    output: "cdef",
    outputTruncated: true,
    outputBytes: 6,
  });
  assertEquals(boundedOutput("x\u{1F600}y", 2).output, "y");
});

Deno.test("a command shows its output, exit code and native outcome", () => {
  const item = {
    type: "commandExecution",
    command: "/bin/bash -lc 'ls'",
    cwd: "/w",
    startedAtMs: 5,
  };
  const status = (value: string, closed = false) =>
    parts({ ...item, status: value }, closed)[0].call!.status;
  assertEquals(
    [
      status("inProgress"),
      status("completed"),
      status("failed"),
      status("declined"),
      status("inProgress", true),
    ],
    ["running", "completed", "error", "denied", "error"],
  );
  const done = parts({
    ...item,
    status: "completed",
    aggregatedOutput: "a\n",
    exitCode: 0,
    completedAtMs: 9,
  });
  assertEquals(done, [{
    kind: "tool",
    id: "t1:i1",
    call: {
      kind: "bash",
      callID: "i1",
      status: "completed",
      time: { start: 5, end: 9 },
      command: "ls",
      cwd: "/w",
      exitCode: 0,
      output: "a\n",
    },
  }]);
});

Deno.test("each kind of tool maps to its OTK kind", () => {
  const kinds = [
    { type: "fileChange", changes: [], status: "completed" },
    { type: "webSearch", query: "q" },
    { type: "imageView", path: "/a.png" },
    {
      type: "mcpToolCall",
      server: "s",
      tool: "t",
      status: "failed",
      error: { message: "no" },
    },
    {
      type: "dynamicToolCall",
      tool: "d",
      status: "completed",
      contentItems: [{ type: "inputText", text: "x" }],
    },
    {
      type: "collabAgentToolCall",
      tool: "spawnAgent",
      receiverThreadIds: ["child"],
      status: "completed",
      prompt: "Go",
    },
    {
      type: "collabAgentToolCall",
      tool: "wait",
      receiverThreadIds: [],
      status: "inProgress",
    },
  ].map((item) => parts(item)[0].call!);
  assertEquals(kinds.map(({ kind, status }) => [kind, status]), [
    ["patch", "completed"],
    ["websearch", "running"],
    ["read", "completed"],
    ["external", "error"],
    ["external", "completed"],
    ["task", "completed"],
    ["external", "running"],
  ]);
  assertEquals([kinds[3].name, kinds[3].error], ["s.t", "no"]);
  assertEquals(kinds[4].output, "x");
  assertEquals(kinds[5].childSessionID as string, "cdxv1-child");
});

Deno.test("reasoning summaries and content stay separate parts", () => {
  assertEquals(
    parts({ type: "reasoning", summary: ["a", "b"], content: ["c"] })
      .map(({ id, text }) => [id, text]),
    [
      ["t1:i1:summary:0", "a"],
      ["t1:i1:summary:1", "b"],
      ["t1:i1:content:0", "c"],
    ],
  );
});

Deno.test("items without an OTK kind still show what happened", () => {
  const titles = [
    { type: "enteredReviewMode", review: "diff" },
    {
      type: "subAgentActivity",
      kind: "started",
      agentThreadId: "c",
      agentPath: "/a",
    },
    { type: "sleep", durationMs: 3000 },
    { type: "imageGeneration" },
    { type: "contextCompaction" },
    { type: "somethingNew" },
  ].map((item) => parts(item)[0].activity!.title);
  assertEquals(titles, [
    "Review started",
    "/a started",
    "Waited",
    "Generated an image",
    "Compacting context",
    "somethingNew",
  ]);
  assertEquals(
    parts({ type: "contextCompaction" }, true)[0].activity!.title,
    "Compaction interrupted",
  );
  assertEquals(parts({ type: "exitedReviewMode", review: "ok" })[0].text, "ok");
  assertEquals(
    parts({ type: "sleep", durationMs: 3000 })[0].activity!.parameters![0]
      .value,
    "3000",
  );
  assertEquals(itemEntry({ type: "plan" }), undefined);
});

Deno.test("prompt files name their thread, and text stays text", () => {
  const entry = itemEntry({
    id: "u1",
    type: "userMessage",
    content: [
      { type: "text", text: "look" },
      { type: "image", url: "data:image/png;base64,AA==" },
      { type: "localImage", path: "/w/a.png" },
      { type: "mention", name: "b.ts", path: "/w/b.ts" },
    ],
  })!;
  assertEquals(
    userParts("th", "t1", entry).map(({ kind, id, name, mime }) => [
      kind,
      id,
      name,
      mime,
    ]),
    [
      ["text", "t1:u1:0", undefined, undefined],
      ["file", "th:t1:u1:1", "Image", "image/png"],
      ["file", "th:t1:u1:2", "a.png", "image/*"],
      ["file", "th:t1:u1:3", "b.ts", "application/octet-stream"],
    ],
  );
});
