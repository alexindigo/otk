// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertExists } from "@std/assert";
import { countLabel, isUncommittedPromptView, promptView } from "@otk/client";
import type { PromptView, PromptViewSource } from "@otk/client";
import type { LedgerState } from "@otk/protocol";
import ts from "typescript";
import type { showPromptDeliverySpinner } from "../components/PromptBubble.tsx";
import type { queuedPromptNoticeText } from "../components/QueuedPromptNotice.tsx";
import { isResumeQueueAvailable } from "../shell/commands/session-actions.ts";

interface CapturedNode {
  tag: string;
  props: Record<string, unknown> | null;
  children: unknown[];
}

function isCapturedNode(value: unknown): value is CapturedNode {
  return value !== null && typeof value === "object" && "tag" in value;
}

/** Find the delivery-label <Show> inside <MessageFooter> regardless of sibling order. */
function deliveryLabelShow(bubble: CapturedNode): CapturedNode {
  const footer = bubble.children.find(
    (child): child is CapturedNode =>
      isCapturedNode(child) && child.tag === "MessageFooter",
  );
  assertExists(footer, "MessageFooter");
  const label = footer.children.find((child): child is CapturedNode => {
    if (!isCapturedNode(child) || child.tag !== "Show") return false;
    const content = child.children[0];
    return isCapturedNode(content) && content.tag === "ChromeMeta" &&
      typeof content.props?.class === "string" &&
      content.props.class.includes("otk-send-meta");
  });
  assertExists(label, "delivery label <Show>");
  return label;
}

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
    PromptBubble(props: { at: number; view: PromptView }): CapturedNode;
  };
}

Deno.test("prompt delivery spinner follows unsettled or waiting signals", async () => {
  const { showPromptDeliverySpinner } = await promptBubbleTemplate();
  for (const unsettled of [true, false]) {
    for (const waiting of [true, undefined] as const) {
      for (const paused of [true, undefined] as const) {
        assertEquals(
          showPromptDeliverySpinner({ unsettled, waiting, paused }),
          !!(unsettled || waiting && !paused),
        );
      }
    }
  }
});

Deno.test("queuedPromptNoticeText and isResumeQueueAvailable enforce every idle-queue gate", async () => {
  const noticeSource = await Deno.readTextFile(
    new URL("../components/QueuedPromptNotice.tsx", import.meta.url),
  );
  const noticeFile = ts.createSourceFile(
    "QueuedPromptNotice.tsx",
    noticeSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const fnNode = noticeFile.statements.find((node) =>
    ts.isFunctionDeclaration(node) &&
    node.name?.text === "queuedPromptNoticeText"
  );
  assertExists(fnNode, "queuedPromptNoticeText");
  const { outputText } = ts.transpileModule(
    fnNode.getText(noticeFile).replace(/export /, ""),
    { compilerOptions: { target: ts.ScriptTarget.ESNext } },
  );
  const noticeText = new Function(
    "countLabel",
    `${outputText}\nreturn queuedPromptNoticeText;`,
  )(countLabel) as typeof queuedPromptNoticeText;
  assertEquals(
    noticeText(1),
    "1 queued item waiting while this session is idle.",
  );
  assertEquals(
    noticeText(3),
    "3 queued items waiting while this session is idle.",
  );

  const base = {
    live: true,
    connected: true,
    advertised: true,
    catalogReady: true,
    working: false,
    resuming: false,
    reverted: false,
    child: false,
    showingLive: true,
    deleted: false,
    matchesCurrent: true,
    queuedInboxCount: 1,
  };
  assertEquals(isResumeQueueAvailable(base), true);
  assertEquals(isResumeQueueAvailable({ ...base, live: false }), false);
  assertEquals(isResumeQueueAvailable({ ...base, connected: false }), false);
  assertEquals(isResumeQueueAvailable({ ...base, advertised: false }), false);
  assertEquals(isResumeQueueAvailable({ ...base, catalogReady: false }), false);
  assertEquals(isResumeQueueAvailable({ ...base, working: true }), false);
  assertEquals(isResumeQueueAvailable({ ...base, resuming: true }), false);
  assertEquals(isResumeQueueAvailable({ ...base, reverted: true }), false);
  assertEquals(isResumeQueueAvailable({ ...base, child: true }), false);
  assertEquals(isResumeQueueAvailable({ ...base, showingLive: false }), false);
  assertEquals(isResumeQueueAvailable({ ...base, deleted: true }), false);
  assertEquals(
    isResumeQueueAvailable({ ...base, matchesCurrent: false }),
    false,
  );
  assertEquals(isResumeQueueAvailable({ ...base, queuedInboxCount: 0 }), false);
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
    const label = deliveryLabelShow(bubble);
    assertEquals(label.props?.when, view.label);
    const meta = label.children[0];
    assert(isCapturedNode(meta), JSON.stringify(source));
    const [spinner, text] = meta.children;
    assert(isCapturedNode(spinner), JSON.stringify(source));
    assertEquals(text, view.label);
    assertEquals(spinner.props?.when, !view.notice, JSON.stringify(source));
    const indicator = spinner.children[0];
    assert(isCapturedNode(indicator), JSON.stringify(source));
    assertEquals(indicator.tag, "ActivityIndicator");
    assertEquals(indicator.props, { small: true, decorative: true });
  }
});
