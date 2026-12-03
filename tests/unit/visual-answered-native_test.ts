// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { readAnsweredQuestion } from "../support/visual-answered-native.ts";

for (const version of ["1.19.3", "2.2.6"]) {
  Deno.test(`canonical answered question reads native ${version} records`, async function nativeAnsweredQuestion() {
    const page = await readAnsweredQuestion({
      version,
      directory: "/project",
      model: { provider: "fixture", model: "studio" },
      promptAt: 1_000,
      askAt: 2_000,
      question: {
        id: "test-ask",
        sessionID: "tstv1-child",
        questions: [{
          text: "Which option?",
          options: [{ label: "Both" }],
          multiple: false,
          custom: true,
        }],
      },
      answers: [["Both"]],
    });
    assertEquals(page.older, null);
    const question = page.items.flatMap((message) => message.parts).find((
      part,
    ) => part.kind === "tool" && part.call.tool === "question");
    assert(question?.kind === "tool" && question.call.tool === "question");
    assertEquals(question.call.questions[0].answer, ["Both"]);
    assertEquals(question.call.time, {
      start: 3_000,
      end: 11_000,
      waitsForUser: true,
    });
    assertEquals(page.items.at(-1)?.time.created, 11_000);
  });
}
