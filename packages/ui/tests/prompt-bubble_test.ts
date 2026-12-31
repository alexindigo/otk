// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertExists } from "@std/assert";
import { isUncommittedPromptView, promptView } from "@otk/client";
import type { PromptView, PromptViewSource } from "@otk/client";
import type { LedgerState } from "@otk/protocol";
import ts from "typescript";
import type { showPromptDeliverySpinner } from "../components/PromptBubble.tsx";

/** Evaluate the real helper and footer JSX without importing a DOM runtime. */
async function promptBubbleTemplate() {
  const source = await Deno.readTextFile(
    new URL("../components/PromptBubble.tsx", import.meta.url),
  );
  const file = ts.createSourceFile(
    "PromptBubble.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const declarations = ["showPromptDeliverySpinner", "PromptBubble"].map(
    (name) => {
      const node = file.statements.find((node) =>
        ts.isFunctionDeclaration(node) && node.name?.text === name
      );
      assertExists(node, name);
      return node.getText(file).replace(/export (default )?/, "");
    },
  );
  const { outputText } = ts.transpileModule(declarations.join("\n"), {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      jsx: ts.JsxEmit.React,
      jsxFactory: "capture",
      jsxFragmentFactory: "Fragment",
    },
  });
  const tags = [
    "Fragment",
    "Show",
    "MessageFooter",
    "ChromeMeta",
    "ActivityIndicator",
    "NoticeFrame",
    "NoticeRow",
  ];
  return new Function(
    "capture",
    ...tags,
    `${outputText}\nreturn { showPromptDeliverySpinner, PromptBubble };`,
  )(
    (
      tag: string,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ) => ({ tag, props, children }),
    ...tags,
  ) as {
    showPromptDeliverySpinner: typeof showPromptDeliverySpinner;
    PromptBubble(props: { at: number; view: PromptView }): {
      children: [{
        children: [unknown, {
          props: { when?: string };
          children: [{
            children: [{
              props: { when: boolean };
              children: [{
                tag: string;
                props: { small: boolean; decorative: boolean };
              }];
            }, string];
          }];
        }];
      }];
    };
  };
}

Deno.test("prompt delivery spinner follows unsettled or waiting signals", async () => {
  const { showPromptDeliverySpinner } = await promptBubbleTemplate();
  for (const unsettled of [true, false]) {
    for (const waiting of [true, undefined] as const) {
      assertEquals(
        showPromptDeliverySpinner({ unsettled, waiting }),
        !!(unsettled || waiting),
      );
    }
  }
});

Deno.test("uncommitted delivery labels render beside a small decorative spinner, not notices", async () => {
  const template = await promptBubbleTemplate();
  const states: LedgerState[] = [
    { phase: "admitted" },
    { phase: "waiting", reason: "current-reply" },
    { phase: "handed", evidence: "in-flight" },
    { phase: "handed", evidence: "acknowledged" },
    { phase: "accepted", evidence: "native-inbox" },
    { phase: "accepted", evidence: "native-history" },
    { phase: "settled", result: "failed", reason: "Refused" },
    { phase: "unknown", evidence: "no-receipt" },
    { phase: "waiting", reason: "consent" },
  ];
  const sources: PromptViewSource[] = [
    { text: "Prompt", local: { phase: "sending" } },
    { text: "Prompt", local: { phase: "recalling" } },
    { text: "Prompt", nativePending: true },
    ...states.map((state): PromptViewSource => ({
      text: "Prompt",
      ledger: {
        messageID: "prompt",
        state,
        createdAt: 1,
        intent: "queue",
        parts: [{ kind: "text", text: "Prompt" }],
      },
    })),
    { text: "Prompt", local: { phase: "not-sent" } },
  ];
  for (const source of sources) {
    const view = promptView(source);
    assert(isUncommittedPromptView(view), JSON.stringify(source));
    assert(view.label || view.notice, JSON.stringify(source));
    assertEquals(
      template.showPromptDeliverySpinner(view),
      !view.notice,
      JSON.stringify(source),
    );
    const bubble = template.PromptBubble({ at: 1, view });
    const label = bubble.children[0].children[1];
    assertEquals(label.props.when, view.label);
    const [spinner, text] = label.children[0].children;
    assertEquals(text, view.label);
    assertEquals(spinner.props.when, !view.notice, JSON.stringify(source));
    assertEquals(spinner.children[0].tag, "ActivityIndicator");
    assertEquals(spinner.children[0].props, { small: true, decorative: true });
  }
});
