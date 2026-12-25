// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import type { PromptPartInput } from "@otk/contract";
import { failureFact, historicalTerminal, idleFact } from "../activity.ts";
import { AdapterFailure } from "../failure.ts";
import { codexSessionID as ids } from "../ids.ts";
import { turnView } from "../messages.ts";
import { promptInput, selectionChange } from "../prompts.ts";
import { tokenFact } from "../usage.ts";

const typed = (text: string) => ({ type: "text", text, text_elements: [] });
const file = (path: string, extra = {}): PromptPartInput => ({
  kind: "file",
  source: "path",
  path,
  ...extra,
});

Deno.test("prompt parts keep their order and nothing is dropped", () => {
  assertEquals(
    promptInput([
      { kind: "text", text: "See src/a.ts" },
      file("src/a.ts"),
      file("src/b.ts"),
      file("src/a.ts", { range: { start: 2, end: 4 } }),
      file("shot.PNG"),
      { kind: "file", source: "upload", mime: "image/png", dataBase64: "AA==" },
    ]),
    [
      typed("See src/a.ts"),
      typed("Attached file: src/b.ts"),
      typed("Attached file: src/a.ts, lines 2-4"),
      { type: "localImage", path: "shot.PNG" },
      { type: "image", url: "data:image/png;base64,AA==" },
    ],
  );
});

Deno.test("an attachment Codex cannot take is refused", () => {
  const refused: PromptPartInput[] = [
    {
      kind: "file",
      source: "upload",
      mime: "application/pdf",
      dataBase64: "A",
    },
    { kind: "agent", name: "x" },
    { kind: "text", text: "" },
  ];
  for (const part of refused) {
    assertThrows(() => promptInput([part]), AdapterFailure);
  }
});

Deno.test("only a real change of model or effort is sent", () => {
  const current = {
    model: { provider: "openai", model: "m1" },
    variant: "low",
  };
  const selection = {
    model: { provider: "openai", model: "m2" },
    variant: "high",
  };
  assertEquals(selectionChange({}, current), {});
  assertEquals(selectionChange({ selection: current }, current), {});
  assertEquals(selectionChange({ selection }, current), {
    model: "m2",
    effort: "high",
  });
  assertEquals(
    selectionChange({ selection, selectionEdits: ["variant"] }, current),
    { effort: "high" },
  );
  assertThrows(
    () =>
      selectionChange(
        { selection: { model: { provider: "other", model: "m1" } } },
        current,
      ),
    AdapterFailure,
    "provider",
  );
});

Deno.test("cached and reasoning tokens are not counted twice", () => {
  assertEquals(
    tokenFact({
      inputTokens: 40,
      cachedInputTokens: 10,
      cacheWriteInputTokens: 5,
      outputTokens: 7,
      reasoningOutputTokens: 2,
    }),
    { input: 25, output: 5, reasoning: 2, cache: { read: 10, write: 5 } },
  );
  assertEquals(tokenFact({ inputTokens: 1 }), undefined);
});

Deno.test("the last turn in history proves how the session ended", () => {
  const items = [{ type: "plan", id: "p", completedAtMs: 7000 }];
  const terminal = historicalTerminal(
    turnView({ id: "t", status: "interrupted", startedAt: 5, items }, 0),
  );
  assertEquals(idleFact(ids.encode("th"), terminal).terminal, {
    terminal: 7000,
    runID: "t",
    outcome: "interrupted",
    origin: "historical",
  });
  assertEquals(historicalTerminal(turnView({ id: "t" }, 0)), undefined);
  assertEquals(failureFact(3).observations, []);
});
