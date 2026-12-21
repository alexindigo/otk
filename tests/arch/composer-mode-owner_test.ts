// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { parse } from "./syntax.ts";

function check(prompt: string, submit: string, actions: string): string[] {
  return [
    ...(submit.match(/<PrimaryAction\b/g)?.length === 1 &&
        !/<(?:ActionButton|button|Show|Switch)\b/.test(submit) &&
        !/\.focus\(|focusControl|onCleanup/.test(submit)
      ? []
      : ["primary count"]),
    ...(submit.includes("action={face().action}") &&
        submit.includes("submitFace(props.join, props.stop)") &&
        submit.includes("state={props.state}") &&
        submit.includes("onInvoke={props.onInvoke}")
      ? []
      : ["owner-bound submit"]),
    ...(prompt.includes("createComposerAction(") &&
        !/label:\s*\(\)\s*=>\s*"(?:Send|Stop)"/.test(prompt)
      ? []
      : ["mode owner"]),
    ...(prompt.includes("activate(composerSendSource(shortcut))") &&
        prompt.includes("submitRoute(") && prompt.includes("activate(route)") &&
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
      '<PrimaryAction/><ActionButton data-action="stop"/>',
      "const busy = resources.entry(id)?.status;",
    ),
    [
      "primary count",
      "owner-bound submit",
      "mode owner",
      "activation owner",
      "run owner",
    ],
  );
});

function leafBoundaries(source: string): string[] {
  return parse(source, "composer-leaf.tsx").program.body.flatMap((node) => {
    if (node.type !== "ImportDeclaration") return [];
    const path = node.source.value;
    return /(?:^@otk\/client$|\/keyboard\/|\/registries\/|\/state\/|\/features\/|(?:^|\/)Composer(?:Field|Notices|Takeover|Footer|Takeovers)?\.tsx$|(?:^|\/)Prompt\.tsx$)/
        .test(path) && node.importKind !== "type"
      ? [path]
      : [];
  });
}

Deno.test("D85 composer leaves only receive data and actions from their coordinator", async () => {
  for (
    const path of [
      "ComposerField.tsx",
      "ComposerNotices.tsx",
      "ComposerTakeover.tsx",
      "footer/ComposerFooter.tsx",
    ]
  ) {
    const source = await Deno.readTextFile(
      `packages/ui/components/prompt/${path}`,
    );
    assertEquals(leafBoundaries(source), [], path);
    assertEquals(
      /\.focus\(|focusControl|PromptContext/.test(source),
      false,
      path,
    );
  }
  assertEquals(
    leafBoundaries(
      `import { useSessionPorts } from "../../registries/session.tsx"; import Sibling from "./ComposerField.tsx";`,
    ),
    ["../../registries/session.tsx", "./ComposerField.tsx"],
  );
});
