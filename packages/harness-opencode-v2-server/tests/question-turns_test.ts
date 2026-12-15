// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  questionTurnBoundaries,
  QuestionTurnWatch,
} from "../question-turns.ts";

Deno.test("native question steps close their boundary and later steps own continuation", function questionBoundaries() {
  const boundaries = questionTurnBoundaries([{
    messageID: "question",
    turnID: "prompt",
    questions: [{ callID: "ask", askedAt: 5 }],
    timing: {
      start: 1,
      end: 5,
      terminal: true,
      source: "native",
      busy: [{ start: 1, end: 5 }],
      waits: [],
    },
  }, {
    messageID: "resume",
    turnID: "prompt",
    questions: [],
    timing: {
      start: 10,
      end: 13,
      terminal: true,
      source: "native",
      busy: [{ start: 10, end: 13 }],
      waits: [],
    },
  }]);
  assertEquals(boundaries, [{
    turnID: "prompt",
    firstID: "question",
    lastID: "question",
    calls: ["ask"],
    timing: { state: "known", start: 1, end: 5, workingMs: 4 },
  }, {
    turnID: "prompt",
    firstID: "resume",
    lastID: "resume",
    calls: [],
    timing: { state: "known", start: 10, end: 13, workingMs: 3 },
  }]);

  const watch = new QuestionTurnWatch();
  watch.seed("different", boundaries);
  assertEquals(watch.edge("different"), false);
  watch.seed("prompt", boundaries);
  assertEquals(watch.edge("prompt"), true);
  assertEquals(watch.edge("next", true), true);
  assertEquals(watch.edge("prompt"), false);
});
