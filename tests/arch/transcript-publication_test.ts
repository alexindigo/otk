// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { HarnessSink, TranscriptIngress } from "@otk/harness";
import type { ContentOp, MessagePage } from "@otk/protocol";
import type { HeldTranscriptWindow } from "../../core/features/held-transcripts.ts";
import { sourceInventory } from "./analysis.ts";
import { literal, nodes, parse, property } from "./syntax.ts";

const projectionName =
  /^(?:ContentReplay|StreamingMarkdown|StreamBuffers)$|lineBatch|splitSettled|coalesc|flush(?:Part|Session|Lines|Tail)|(?:pending|settled)(?:Tail|Block|Line)|framePublication/i;

/** Adapter names and dependencies describe native acquisition, not paint. */
function projectionViolations(text: string, path: string): string[] {
  const problems = new Set<string>();
  for (const node of nodes(parse(text, path))) {
    if (node.type.startsWith("JSX")) problems.add("JSX");
    if (node.type === "ImportDeclaration") {
      if (
        /^(?:@otk\/(?:ui|client)|solid-js|react)(?:\/|$)/.test(
          node.source.value,
        )
      ) {
        problems.add(node.source.value);
      }
      if (
        ["@otk/content", "@otk/harness"].includes(node.source.value) &&
        node.specifiers.some((value) =>
          value.type === "ImportNamespaceSpecifier"
        )
      ) problems.add("use named translation imports");
    }
    if (node.type === "Identifier" || node.type === "PrivateName") {
      const name = node.type === "Identifier" ? node.name : node.id.name;
      if (projectionName.test(name) || name === "requestAnimationFrame") {
        problems.add(name);
      }
    }
    if (node.type === "MemberExpression" && node.computed) {
      const name = literal(node.property);
      if (name && projectionName.test(name)) problems.add(name);
    }
    if (
      node.type === "ObjectProperty" && property(node.key) === "op" &&
      literal(node.value) === "part.blocks"
    ) problems.add("part.blocks producer");
  }
  return [...problems].sort();
}

Deno.test("native adapters translate unbatched transcript facts and never schedule presentation", async () => {
  const files = await sourceInventory({
    directories: ["packages/"],
    include: (path) => /^packages\/harness-[^/]+\/.*\.[cm]?[jt]sx?$/.test(path),
  });
  assertEquals(
    [...files].flatMap(([path, text]) =>
      projectionViolations(text, path).map((problem) => `${path}: ${problem}`)
    ),
    [],
  );
});

Deno.test("translation-only boundary accepts transport and lifecycle and rejects projection bypasses", () => {
  assertEquals(
    projectionViolations(
      `
    import type { TranscriptIngress } from "@otk/harness";
    import { parseDiff } from "@otk/content";
    function translate(port: TranscriptIngress, id: string, delta: string) {
      port.append(id, "reply", "text", delta);
      port.sessionEnded(id, "idle");
      return parseDiff(delta);
    }
    const query = 'SELECT coalesce(ts,0) FROM native';
    function reconnect(retry: () => void) { setTimeout(retry, 50); }
    if (event.op === "part.blocks") throw Error("producer-only");
  `,
      "allowed.ts",
    ),
    [],
  );
  assertEquals(
    projectionViolations(
      `
    import { StreamingMarkdown as Parser } from "@otk/content";
    import { ContentReplay as Replay } from "@otk/harness";
    import { createSignal } from "solid-js";
    const lineBatch = new Parser();
    const pendingTail = coalesce(native);
    owner["flushSession"](id);
    requestAnimationFrame(() => sink.content(id, { op: "part.blocks" }));
    const view = <p>{pendingTail}</p>;
  `,
      "rejected.tsx",
    ),
    [
      "ContentReplay",
      "JSX",
      "StreamingMarkdown",
      "coalesce",
      "flushSession",
      "lineBatch",
      "part.blocks producer",
      "pendingTail",
      "requestAnimationFrame",
      "solid-js",
    ],
  );
});

type BrowserSuffix = Extract<ContentOp, { op: "part.blocks" }>;
type Rejects<Input, Target> = Input extends Target ? false : true;
Deno.test("held window and its existing-row ingress reject browser publication types", () => {
  const contracts: [
    Rejects<
      BrowserSuffix,
      Parameters<NonNullable<HarnessSink["heldContent"]>>[1]
    >,
    Rejects<BrowserSuffix, Parameters<TranscriptIngress["retain"]>[1]>,
    Rejects<BrowserSuffix, Parameters<HeldTranscriptWindow["content"]>[1]>,
    Rejects<MessagePage, Parameters<HeldTranscriptWindow["newest"]>[1]>,
  ] = [true, true, true, true];
  assertEquals(contracts, [true, true, true, true]);
});
