// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { actionHandler } from "../keyboard/action-handler.ts";

Deno.test("a plain owned action never receives command context as an optional argument", () => {
  function openProject(project: string, attention?: boolean) {
    return { project, attention };
  }
  const run = actionHandler(openProject);

  assertEquals(run({ transition: true }, "Editor"), {
    project: "Editor",
    attention: undefined,
  });
});

Deno.test("an explicit command handler can publish its owned result", async () => {
  let completed = 0;
  const run = actionHandler({
    async run(context, value: string) {
      await Promise.resolve();
      context.published?.();
      return value;
    },
  });
  const result = run({ published: () => completed++ }, "saved");

  assertEquals(completed, 0);
  assertEquals(await result, "saved");
  assertEquals(completed, 1);
});
