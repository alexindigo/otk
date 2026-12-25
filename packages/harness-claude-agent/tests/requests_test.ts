// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import type { RequestsReport } from "@otk/contract";
import { encodeID } from "../ids.ts";
import {
  approvalRequest,
  needsPerson,
  questionRequest,
  questionResult,
  RequestQueue,
  suggestionLabel,
} from "../requests.ts";

type Ask = Parameters<CanUseTool>[2];
const session = encodeID("11111111-1111-4111-8111-111111111111");
const other = encodeID("22222222-2222-4222-8222-222222222222");
const ask = (more: Partial<Ask> = {}): Ask => ({
  signal: new AbortController().signal,
  toolUseID: "t",
  requestId: "r",
  ...more,
});
const rules = (destination: "localSettings" | "session") => ({
  type: "addRules" as const,
  behavior: "allow" as const,
  rules: [{ toolName: "Bash", ruleContent: "ls *" }],
  destination,
});
const question = {
  questions: [{
    question: "Which?",
    header: "Pick",
    multiSelect: true,
    options: [{ label: "A", description: "a" }, { label: "B" }],
  }, { question: "Why?", options: [] }],
};

function queue() {
  const reports: Omit<RequestsReport, "stream">[] = [];
  const requests = new RequestQueue((input) => reports.push(input), () => 7);
  return { requests, reports };
}

const kinds = (name: string, more: Partial<Ask>) =>
  approvalRequest("r", name, {}, ask(more), 0).request.options?.map((
    { kind },
  ) => kind);

Deno.test("each suggestion is offered with its real scope", () => {
  const suggestions = [
    rules("localSettings"),
    rules("session"),
    {
      type: "setMode" as const,
      mode: "acceptEdits" as const,
      destination: "session" as const,
    },
    { ...rules("session"), behavior: "deny" as const },
  ];
  const { request } = approvalRequest(
    "r",
    "Bash",
    { command: "ls" },
    ask({ suggestions }),
    3,
  );
  assertEquals(request.options, [
    { id: "allow", label: "Allow once", kind: "allow_once" },
    {
      id: "suggestion:0",
      label: "Allow Bash(ls *) in this project",
      kind: "allow_always",
    },
    {
      id: "suggestion:1",
      label: "Allow Bash(ls *) for this session",
      kind: "claude:allow_session",
    },
    {
      id: "suggestion:2",
      label: "Allow and switch to acceptEdits mode for this session",
      kind: "claude:allow_session",
    },
    { id: "deny", label: "Deny", kind: "reject_once" },
  ]);
  assertEquals(request.detail, { kind: "bash", command: "ls" });
  assertEquals(
    suggestionLabel({
      type: "addDirectories",
      directories: ["/a"],
      destination: "session",
    }),
    "Allow work in /a for this session",
  );
  assertEquals(
    kinds("Bash", { suggestions, suppressAlwaysAllowRule: true }),
    ["allow_once", "reject_once"],
  );
});

Deno.test("an ask that needs a person never offers what OTK can take by itself", () => {
  for (
    const mark of [
      { defaultToNo: true },
      { autoModeUnchecked: true as const },
      { matchedAskRule: { source: "user", toolName: "Bash" } },
      { requiresUserInteraction: true } as Partial<Ask>,
    ]
  ) {
    assertEquals(needsPerson(ask(mark)), true);
    assertEquals(kinds("Bash", mark), ["claude:allow_once", "reject_once"]);
  }
  assertEquals(needsPerson(ask()), false);
});

Deno.test("a plan shows its text and is only accepted by hand", () => {
  const { request } = approvalRequest(
    "r",
    "ExitPlanMode",
    { plan: "# Plan" },
    ask({ suggestions: [rules("localSettings")] }),
    0,
  );
  assertEquals(request.detail, { kind: "generic", summary: "# Plan" });
  assertEquals(request.options?.map(({ kind }) => kind), [
    "claude:accept_plan",
    "claude:accept_plan",
    "reject_once",
  ]);
});

Deno.test("an answer goes back in the form of the question", () => {
  const request = questionRequest("r", question, ask(), 0);
  assertEquals(
    request.questions?.map(({ text, header, multiple, custom }) => [
      text,
      header,
      multiple,
      custom,
    ]),
    [["Which?", "Pick", true, true], ["Why?", undefined, false, true]],
  );
  assertEquals(questionResult(question, [["A", "other"], []]), {
    behavior: "allow",
    updatedInput: { ...question, answers: { "Which?": "A, other" } },
  });
  assertEquals(questionResult(question, undefined).behavior, "deny");
});

Deno.test("a reply answers its own ask once and removes it", async () => {
  const { requests, reports } = queue();
  const answer = requests.asks(session)("Bash", { command: "ls" }, ask());
  assertEquals(requests.list(session, "permission").length, 1);
  assertEquals(requests.list(session, "question"), []);
  assertEquals(requests.list(other, "permission"), []);
  await assertRejects(() =>
    requests.reply({ requestID: "r", optionId: "nope" }, {})
  );
  await requests.reply(
    { requestID: "r", optionId: "deny", note: "Use rg" },
    {},
  );
  assertEquals(await answer, { behavior: "deny", message: "Use rg" });
  assertEquals(reports.map(({ upsert, remove }) => [upsert?.length, remove]), [
    [1, undefined],
    [undefined, ["r"]],
  ]);
  await assertRejects(() =>
    requests.reply({ requestID: "r", optionId: "allow" }, {})
  );
});

Deno.test("a question can be answered or dismissed", async () => {
  const { requests } = queue(), asks = requests.asks(session);
  const first = asks("AskUserQuestion", question, ask());
  await requests.answer({ requestID: "r", answers: [["B"], ["x"]] }, {});
  assertEquals((await first)?.behavior, "allow");
  const second = asks("AskUserQuestion", question, ask());
  await requests.answer({ requestID: "r" }, {});
  assertEquals((await second)?.behavior, "deny");
});

Deno.test("asks go away with a cancel and with their process", async () => {
  const { requests, reports } = queue(), cancel = new AbortController();
  const asks = requests.asks(session);
  const first = asks("Bash", {}, ask({ signal: cancel.signal }));
  cancel.abort();
  assertEquals((await first)?.behavior, "deny");
  const second = asks("Bash", {}, ask({ requestId: "s" }));
  void requests.asks(other)("Bash", {}, ask({ requestId: "o" }));
  requests.retire(session);
  assertEquals((await second)?.behavior, "deny");
  assertEquals([requests.has(session), requests.has(other)], [false, true]);
  assertEquals(reports.flatMap(({ remove = [] }) => remove), ["r", "s"]);
});
