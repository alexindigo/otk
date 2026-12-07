// SPDX-License-Identifier: LGPL-3.0-only
// D85 for every composer send (addendum 1): the Prompt Ledger is the one
// owner of a send, and its projection is the one view of it.
import { assertEquals } from "@std/assert";
import { productionSources } from "./analysis.ts";

const browser = (file: string) =>
  /^(packages\/client|packages\/ui|web\/src)\//.test(file) &&
  !file.endsWith(".css");

/** Calls that send a prompt, command or shell command directly. */
export function directSends(text: string): string[] {
  return [
    ...text.matchAll(
      /\b(?:call|rpc|start|prepare|request)\s*\(\s*["'`]session\.(?:prompt|command|shell)["'`]/g,
    ),
  ].map((match) => match[0]);
}

/** Writes of pending send rows into a transcript. */
export function pendingRowWrites(text: string): string[] {
  return [
    ...text.matchAll(
      /\b(?:transcript|projection)\??\.(?:send|cancelSend)\??\.?\(/g,
    ),
  ].map((match) => match[0]);
}

Deno.test("D85 checks recognize direct sends and pending-row writes", () => {
  assertEquals(directSends(`rpc.call("session.shell", input)`), [
    `call("session.shell"`,
  ]);
  assertEquals(directSends(`ctx.rpc( 'session.prompt', input)`), [
    `rpc( 'session.prompt'`,
  ]);
  assertEquals(directSends(`rpc.call("session.outbox.enqueue", input)`), []);
  assertEquals(directSends(`state.method === "session.prompt"`), []);
  assertEquals(pendingRowWrites(`transcript?.send?.(pending)`), [
    "transcript?.send?.(",
  ]);
  assertEquals(pendingRowWrites(`projection.cancelSend(id)`), [
    "projection.cancelSend(",
  ]);
  // Branch history's own cancelSend is a choice, not a transcript row.
  assertEquals(pendingRowWrites(`history.cancelSend(target)`), []);
  assertEquals(pendingRowWrites(`connection.send({ t: "view" })`), []);
});

Deno.test("D85: the browser sends only through the ledger enqueue", async () => {
  const offenders: string[] = [];
  for (const [file, text] of await productionSources()) {
    if (!browser(file)) continue;
    for (const call of directSends(text)) offenders.push(`${file}: ${call}`);
  }
  assertEquals(offenders, []);
});

Deno.test("D85: only the ledger view writes pending send rows into a transcript", async () => {
  // The transcript owns its own rows; the ledger view is their one writer.
  const owners = new Set([
    "packages/client/prompt-ledger-view.ts",
    "packages/client/transcript.ts",
    "packages/client/transcript-projection.ts",
  ]);
  const offenders: string[] = [];
  for (const [file, text] of await productionSources()) {
    if (!browser(file) || owners.has(file)) continue;
    for (const write of pendingRowWrites(text)) {
      offenders.push(`${file}: ${write}`);
    }
  }
  assertEquals(offenders, []);
});

Deno.test("D85: a bubble's label and actions come only from promptView()", async () => {
  const sources = await productionSources();
  const message = sources.get("packages/ui/components/Message.tsx")!;
  const bubble = sources.get("packages/ui/components/PromptBubble.tsx")!;
  // Message renders a prompt only through PromptBubble, fed the prompt's
  // one view: the ledger's record, else its history.
  assertEquals(
    [/\bdelivery\??[.:]/, /sendLabel/, /"Queued"/, /"Sending/].filter((rule) =>
      rule.test(message)
    ).map(String),
    [],
  );
  assertEquals(/props\.prompt\?\.view\(/.test(message), true);
  assertEquals(/historyPromptView\(/.test(message), true);
  assertEquals(/<PromptBubble[\s\S]*?view=\{view\(\)\}/.test(message), true);
  // PromptBubble draws the label and every action from that view.
  assertEquals(
    [/"Queued"/, /"Sending/, /"Not sent/, /label: "/].filter((rule) =>
      rule.test(bubble)
    ).map(String),
    [],
  );
});

Deno.test("D85: no legacy delivery owner remains", async () => {
  const offenders: string[] = [];
  for (const [file, text] of await productionSources()) {
    if (file.endsWith(".css")) continue;
    for (
      const name of [
        "SessionDelivery",
        "session-delivery",
        "reload-sends",
        "createReloadSends",
      ]
    ) if (text.includes(name)) offenders.push(`${file}: ${name}`);
  }
  assertEquals(offenders, []);
});
