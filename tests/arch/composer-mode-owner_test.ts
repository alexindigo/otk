// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";

function check(prompt: string, submit: string, actions: string): string[] {
  return [
    ...(submit.match(/<PrimaryAction\b/g)?.length === 1
      ? []
      : ["primary count"]),
    ...(submit.match(/data-action="stop"/g)?.length === 1 &&
        submit.includes("when={props.showStop}") &&
        submit.includes("props.stop.available") &&
        submit.includes("props.onStop()")
      ? []
      : ["independent stop"]),
    ...(prompt.includes("createComposerAction(") &&
        !/label:\s*\(\)\s*=>\s*"(?:Send|Stop)"/.test(prompt)
      ? []
      : ["mode owner"]),
    ...(prompt.includes('activate("enter")') &&
        prompt.includes('activate("button")') &&
        prompt.includes('activate("interrupt")') &&
        !/composerReady|prompt\.send["']|createSubmissionIntent|composerMode\(/
          .test(prompt)
      ? []
      : ["activation owner"]),
    ...(/\.entry\([^;]*?\)\?*\.status/.test(actions) ? ["run owner"] : []),
  ];
}

Deno.test("the composer borrows mode and session execution from their owners", async () => {
  const [prompt, submit, actions] = await Promise.all([
    Deno.readTextFile("packages/ui/components/Prompt.tsx"),
    Deno.readTextFile("packages/ui/components/prompt/footer/SubmitControl.tsx"),
    Deno.readTextFile("packages/client/session-actions.ts"),
  ]);
  assertEquals(check(prompt, submit, actions), []);
  assertEquals(
    check(
      "",
      "<PrimaryAction/><PrimaryAction/>",
      "const busy = resources.entry(id)?.status;",
    ),
    [
      "primary count",
      "independent stop",
      "mode owner",
      "activation owner",
      "run owner",
    ],
  );
});
