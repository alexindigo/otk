// SPDX-License-Identifier: LGPL-3.0-only
import type { ContentOp, IndexOp } from "@otk/protocol";
import type { Locator, Page, TestInfo } from "@playwright/test";
import {
  type RenderEnding,
  renderEndTargets,
} from "../../../support/fixture-control.ts";
import { publishesExactTail } from "../../../support/render-stability-wire.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import { settledNativeReply } from "../../pages/transcript.ts";

const corpus = [
  {
    kind: "atx",
    text: "## Stable heading\n\nLead paragraph.\n\n",
    shown: "Lead paragraph.",
  },
  { kind: "table.header", text: "| Name | Value |\r\n", shown: "Name" },
  {
    kind: "table.delimiter",
    text: "| --- | --- |\r\n| Alpha | one |\r\n",
    shown: "Alpha",
  },
  { kind: "table.more", text: "| Beta | two |\n", shown: "Beta" },
  {
    kind: "setext.line",
    text: "\nPromoted heading\n",
    shown: "Promoted heading",
  },
  { kind: "setext.underline", text: "---\n", shown: "Promoted heading" },
  { kind: "list", text: "\n- First item\n", shown: "First item" },
  {
    kind: "list.nested",
    text: "  - Nested item\n  - Another nested item\n",
    shown: "Another nested item",
  },
  { kind: "quote", text: "\n> A quoted line\n", shown: "A quoted line" },
  {
    kind: "quote.more",
    text: "> Another quoted line\n",
    shown: "Another quoted line",
  },
  { kind: "code", text: "\n```text\na code line\n", shown: "a code line" },
  {
    kind: "code.more",
    text: "the next code line\n",
    shown: "the next code line",
  },
  {
    kind: "mixed",
    text: "```\n\nFinal **emphasis** 😀.",
    shown: "Final emphasis 😀.",
  },
] as const;

const source = corpus.map(({ text }) => text).join("");

function tombstone(frame: Frame, id: string): boolean {
  return frame.t === "index.patch" &&
    (frame.ops as IndexOp[]).some((op) =>
      op.op === "upsert"
        ? op.entry.id === id && !!op.entry.deleted
        : op.id === id &&
          (op.op === "remove" || op.op === "digest" && !!op.deleted)
    );
}

async function sendNative(
  state: import("../../fixtures/test-state.ts").TestState,
  id: string,
  text: string,
) {
  // Start at native ingress. The independently tested browser send ledger
  // legitimately swaps the initiating user row's hint and actions at the end.
  await state.native(`/session/${id}/prompt_async`, "POST", {
    model: { providerID: "fake", modelID: "scripted" },
    parts: [{ type: "text", text }],
  });
}

type Socket = Awaited<ReturnType<typeof wire>>;
const tailText = "The unfinished tail 😀.";
const firstLine = "A published line.";

function terminalText(target: RenderEnding): string {
  // Exercise a genuinely settled block (not just the pending Markdown slot)
  // before cutting the owner. The unfinished line is its own paragraph.
  return target === "owner-loss"
    ? `## ${firstLine}\n\n${tailText}`
    : `${firstLine}\n${tailText}`;
}

function containsTail(frame: Frame, id: string, messageID: string): boolean {
  if (frame.t !== "content" || frame.sessionID !== id) return false;
  const event = frame.event as ContentOp;
  return ((event.op === "part.upsert" || event.op === "part.blocks") &&
      event.messageID === messageID || event.op === "message.upsert" &&
      event.message.id === messageID) &&
    JSON.stringify(event).includes(tailText);
}

async function observeTerminal(
  row: Locator,
  info: TestInfo,
  socket: Socket,
  id: string,
  messageID: string,
  target: Exclude<RenderEnding, "owner-loss">,
  reachTerminal: () => Promise<void>,
) {
  await expect(row).toContainText(firstLine);
  await expect(row).not.toContainText(tailText);
  const observed = await markdownWitness(row);
  const from = socket.received.length;
  // Isolate numbered transcript publication from terminal index and outbox
  // frames, which change edit affordances and status icons and have their own
  // whole-DOM matrix. Keep every content sequence contiguous and retain the
  // original arrival order so the tail must precede the held tombstone.
  let published = false;
  socket.hold((frame) => {
    if (published || frame.t !== "content" || frame.sessionID !== id) {
      return true;
    }
    published = containsTail(frame, id, messageID);
    return false;
  });
  try {
    await reachTerminal();
    await expect(row).toContainText(tailText);
    if (target === "delete") {
      await expect.poll(() =>
        socket.held.some(({ frame }) => tombstone(frame, id))
      )
        .toBe(true);
      const suffix = socket.received.slice(from);
      const lastText = suffix.findIndex((frame) =>
        containsTail(frame, id, messageID)
      );
      expect(lastText).toBeGreaterThanOrEqual(0);
      expect(lastText).toBeLessThan(
        suffix.findIndex((frame) => tombstone(frame, id)),
      );
    }
    await reportTerminal(info, observed, target);
  } finally {
    await observed.dispose();
    socket.release();
  }
}

async function observeOwnerLoss(
  row: Locator,
  info: TestInfo,
  socket: Socket,
  sessionID: string,
  messageID: string,
  partID: string,
  cutOwner: () => Promise<void>,
) {
  await expect(row.getByRole("heading", { name: firstLine, exact: true }))
    .toBeVisible();
  await expect(row).not.toContainText(tailText);
  const observed = await markdownWitness(row);
  const expected = { sessionID, messageID, partID, text: tailText };
  const connections = socket.connections();
  try {
    expect(connections).toEqual({ opened: 1, closed: 0 });
    expect(
      socket.received.some((frame) =>
        publishesExactTail(frame, expected) ||
        JSON.stringify(frame).includes(tailText)
      ),
    ).toBe(false);
    const from = socket.received.length;
    let heldTail = false;
    socket.hold((frame) => {
      // Preserve pre-tail content sequencing but fence pages, status and
      // alternate terminal input. Once the tail arrives hold everything else.
      if (heldTail || frame.t !== "content" || frame.sessionID !== sessionID) {
        return true;
      }
      if (publishesExactTail(frame, expected)) {
        heldTail = true;
        return true;
      }
      const event = frame.event as ContentOp;
      return event.op === "session.error" || event.op === "stream.reconcile" ||
        (event.op === "message.upsert" && event.message.id === messageID) ||
        JSON.stringify(event).includes(tailText);
    });
    await cutOwner();
    const withheldTail = () =>
      socket.held.find(({ frame }) => publishesExactTail(frame, expected));
    await expect.poll(withheldTail).toBeDefined();
    const tail = withheldTail()!;
    expect(socket.received.indexOf(tail.frame)).toBeGreaterThanOrEqual(from);
    await expect(row).not.toContainText(tailText);
    // Deliver only the real numbered frame, not a queued header or page.
    socket.held.splice(socket.held.indexOf(tail), 1);
    tail.deliver();
    await expect(row.getByText(tailText, { exact: true })).toBeVisible();
    expect(socket.connections()).toEqual(connections);
    await reportTerminal(info, observed, "owner-loss");
    await info.attach("owner-loss-publication", {
      body: JSON.stringify(tail.frame),
      contentType: "application/json",
    });
  } finally {
    await observed.dispose();
    socket.release();
  }
}

async function reportTerminal(
  info: TestInfo,
  observed: Awaited<ReturnType<typeof markdownWitness>>,
  target: RenderEnding,
) {
  const { outsideNodes, ...result } = await observed.evaluate((finish) =>
    finish()
  );
  if (outsideNodes.length) {
    console.log(`terminal outside nodes: ${JSON.stringify(outsideNodes)}`);
  }
  expect(result, target).toEqual({
    removed: 0,
    kindChanges: 0,
    unrelatedAdded: 0,
    unrelatedRemoved: 0,
  });
  const report = JSON.stringify({ target, ...result });
  console.log(`render terminal: ${report}`);
  await info.attach("terminal-invariant", {
    body: report,
    contentType: "application/json",
  });
}

/** Watch the whole document, so a replaced ancestor cannot evade the count.
 * Record every pre-existing element inside the changed part, including hidden
 * measurements and the persistent pending slot. Text nodes are not blocks. */
async function markdownWitness(part: Locator) {
  return await part.evaluateHandle((root) => {
    const scope = root.closest("[data-message]")!;
    const outside = new WeakSet<Element>();
    const inside = new WeakSet([
      root,
      ...Array.from(root.querySelectorAll("*")),
    ]);
    const removed = new Set<Element>();
    const unrelatedRemoved = new Set<Element>();
    const unrelatedAdded = new Set<Element>();
    const ownership = new Map<Element, string>();
    const location = (node: Element) =>
      `${
        node.closest("[data-message]")?.getAttribute("data-message")
      }: ${node.localName}.${node.getAttribute("class")}`;
    const kinds = () =>
      Array.from(root.querySelectorAll(".otk-prose-block")).map(
        (item) => item.firstElementChild?.tagName ?? "",
      );
    const before = kinds();
    const flatten = (nodes: NodeList) =>
      Array.from(nodes).flatMap((node) =>
        node instanceof Element
          ? [node, ...Array.from(node.querySelectorAll("*"))]
          : []
      );
    for (
      const node of Array.from(document.querySelectorAll(
        "[data-message], [data-message] *",
      ))
    ) {
      if (node.closest("[data-message]") !== scope) {
        outside.add(node);
        ownership.set(node, location(node));
      }
    }
    function count(records: MutationRecord[]) {
      for (const record of records) {
        for (const node of flatten(record.removedNodes)) {
          if (inside.has(node)) removed.add(node);
          if (outside.has(node)) unrelatedRemoved.add(node);
        }
        // Only other message records are out of scope for this content step.
        // Shell/index/attention can update independently while native is live;
        // those element identities are measured in the scripted wire witness.
        if ((record.target as Element).closest?.("[data-message]") !== scope) {
          for (const node of flatten(record.addedNodes)) {
            const owner = node.closest("[data-message]");
            if (owner && owner !== scope) {
              unrelatedAdded.add(node);
              ownership.set(node, location(node));
            }
          }
        }
      }
    }
    const observer = new MutationObserver(count);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      count(observer.takeRecords());
      observer.disconnect();
      const after = kinds();
      return {
        removed: removed.size,
        kindChanges: before.filter((kind, i) => after[i] !== kind).length,
        unrelatedAdded: unrelatedAdded.size,
        unrelatedRemoved: unrelatedRemoved.size,
        outsideNodes: [...unrelatedAdded, ...unrelatedRemoved].map((node) =>
          ownership.get(node)
        ),
      };
    };
  });
}

async function observeCorpus(
  page: Page,
  info: TestInfo,
  advance: (step: typeof corpus[number], index: number) => Promise<void>,
) {
  const part = page.locator('[data-message][data-role="assistant"] .otk-text')
    .last();
  const results = [];
  for (const [i, step] of corpus.entries()) {
    const witness = i ? await markdownWitness(part) : undefined;
    await advance(step, i);
    await expect(part).toContainText(step.shown);
    // The underline adds no visible words. Wait for semantic publication,
    // not an arbitrary quiet period or a locator already satisfied beforehand.
    if (step.kind === "setext.underline") {
      await expect(part.getByRole("heading", { name: step.shown })).toHaveCount(
        1,
      );
    }
    await page.evaluate(() =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
    );
    if (witness) {
      const { outsideNodes, ...result } = await witness.evaluate((finish) =>
        finish()
      );
      if (outsideNodes.length) {
        console.log(`Markdown outside nodes: ${JSON.stringify(outsideNodes)}`);
      }
      await witness.dispose();
      results.push({ kind: step.kind, ...result });
      expect.soft(result, step.kind).toEqual({
        removed: 0,
        kindChanges: 0,
        unrelatedAdded: 0,
        unrelatedRemoved: 0,
      });
    }
  }
  await expect(part.getByRole("table")).toHaveCount(1);
  await expect(part.getByRole("heading", { name: "Promoted heading" }))
    .toHaveCount(1);
  await expect(part.locator("li ul li")).toHaveCount(2);
  await expect(part.locator("blockquote")).toContainText("Another quoted line");
  await expect(part.locator("pre")).toContainText("the next code line");
  await expect(part.locator("strong")).toHaveText("emphasis");
  console.log(`markdown stability: ${JSON.stringify(results)}`);
  await info.attach("markdown-invariants", {
    body: JSON.stringify(results),
    contentType: "application/json",
  });
}

test.describe("native streamed Markdown", () => {
  test.use({ profile: "revert-native" });

  test("composer.markdown-corpus-never-replaces-settled-blocks", {
    tag: ["@composer", "@messages", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    test.setTimeout(90_000);
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Markdown stability corpus",
    });
    await page.setViewportSize({ width: 1600, height: 1400 });
    const socket = await wire(page);
    await openSession(state, page, id);
    const answer = await state.queue(corpus.map(({ text }) => text), "stepped");
    const send = "Stream the Markdown corpus";
    await sendNative(state, id, send);
    await expect.poll(async () =>
      receivedPrompt(
        (await state.observe<{ requests: unknown[] }>()).requests,
        send,
      )
    ).toBe(true);
    let released = 0;
    try {
      await observeCorpus(page, info, async (_step, index) => {
        // The final Markdown assertion does not include the index's
        // independently published editing availability for prompt rows.
        if (index === corpus.length - 1) {
          socket.hold((frame) =>
            frame.t !== "content" || frame.sessionID !== id
          );
        }
        await state.release(answer.gate);
        released++;
      });
    } finally {
      socket.release();
      while (released++ < corpus.length) await state.release(answer.gate);
    }
    await settledNativeReply(state, id, source);
  });
});

test.describe("native terminal text publication", () => {
  test.use({ profile: "messages-render-stability" });

  for (const target of renderEndTargets) {
    test(`composer.unfinished-line-native-${target}`, {
      tag: ["@composer", "@messages", "@isolated"],
    }, async ({ isolatedState: state, page }, info) => {
      test.setTimeout(60_000);
      const { id } = await state.native<{ id: string }>("/session", "POST", {
        title: `Render stability ${target}`,
      });
      const lease = state.lease.lease;
      await state.controller.call("scenario", {
        lease,
        action: "hold",
        sessionID: id.replace(/^opcv[12]-/, ""),
      });
      const socket = await wire(page);
      await openSession(state, page, id);
      const text = terminalText(target);
      const reply = await state.controller.call<{ gate: string }>(
        "queueScript",
        {
          lease,
          chunks: [text],
          gate: "held",
          ...(target === "error"
            ? { streamError: "Render stability stream failure" }
            : {}),
        },
      );
      await sendNative(
        state,
        id,
        `Exercise ${target} with a held partial line`,
      );
      type NativeEvidence = {
        deltas: {
          messageID: string;
          partID: string;
          delta: string;
          sourceRef?: string;
        }[];
        terminal?: { type: string };
        earlyTerminal?: string;
        suppressed: string[];
        cutStreams: number;
        refusedStreams: number;
      };
      const readEvidence = () =>
        state.observe<{
          active: number;
          transport: { render: NativeEvidence };
        }>({ fields: ["active", "transport"] });
      const read = async () => (await readEvidence()).transport.render;
      await expect.poll(async () =>
        (await read()).deltas.map(({ delta }) => delta).join("")
      )
        .toBe(text);
      const { messageID, partID, sourceRef } = (await read()).deltas[0];
      const row = page.locator(`[data-message="${messageID}"] .otk-text`);
      await expect.poll(async () => {
        const header = socket.received.find((frame) => {
          const event = frame.event as ContentOp | undefined;
          return frame.t === "content" && frame.sessionID === id &&
            event?.op === "message.upsert" && event.message.id === messageID &&
            event.message.source?.ref;
        })?.event as Extract<ContentOp, { op: "message.upsert" }> | undefined;
        // V1 has a public part reference from its native snapshot. V2 exposes
        // the assistant header reference before the streamed block ends.
        const ref = sourceRef ?? header?.message.source?.ref;
        if (!ref) return;
        const result = await state.product("source.get", {
          sessionID: id,
          ref,
        });
        if (typeof result?.preview === "string") {
          const source = JSON.parse(result.preview);
          return sourceRef ? source.text : source.content?.find((part: {
            type: string;
          }) => part.type === "text")?.text;
        }
      }).toBe(text);
      const arm = () =>
        state.controller.call<void>("scenario", {
          lease,
          action: "render-end",
          target,
        });
      try {
        if (target === "owner-loss") {
          expect((await readEvidence()).active).toBe(1);
          await observeOwnerLoss(row, info, socket, id, messageID, partID, arm);
          const { active, transport: { render } } = await readEvidence();
          // Leave provider finish held and the event owner fenced through the
          // verdict; the isolated lease cleanup releases the provider later.
          expect(active).toBe(1);
          expect(render.cutStreams).toBeGreaterThan(0);
          expect(render.terminal).toBeUndefined();
          expect(render.earlyTerminal).toBeUndefined();
        } else {
          await observeTerminal(
            row,
            info,
            socket,
            id,
            messageID,
            target,
            async () => {
              await arm();
              if (target === "aborted" || target === "delete") {
                await state.native(`/session/${id}/abort`, "POST");
                if (target === "delete") {
                  await state.native(`/session/${id}`, "DELETE");
                }
              } else await state.release(reply.gate);
              await expect.poll(async () => (await read()).terminal?.type)
                .toBeTruthy();
            },
          );
        }
        await info.attach("native-terminal-authority", {
          body: JSON.stringify(await read()),
          contentType: "application/json",
        });
      } finally {
        await state.controller.call("scenario", { lease, action: "release" });
      }
    });
  }
});

test.describe("harness-neutral streamed Markdown", () => {
  test.use({ profile: "contract-messages-render-stability" });

  test("composer.markdown-corpus-raw-harness-parity", {
    tag: ["@composer", "@messages", "@isolated", "@contracts"],
  }, async ({ isolatedState: state, page }, info) => {
    const { session } = await state.observe<{ session: string }>();
    await page.setViewportSize({ width: 1600, height: 1400 });
    // The fake has no prompt capability; attach a real live transcript.
    await page.goto(`${state.url}/#/local/${session}`);
    await expect.poll(async () =>
      (await state.observe<{ subscribed: boolean }>()).subscribed
    ).toBe(true);
    const control = (params: {
      action: "render-start" | "render-step" | "render-end";
      text?: string;
      target?: RenderEnding;
    }) =>
      state.controller.call("scenario", {
        lease: state.lease.lease,
        ...params,
      });
    await control({ action: "render-start" });
    await observeCorpus(page, info, async (step, i) => {
      await control({ action: "render-step", text: step.text });
      if (i === corpus.length - 1) {
        await control({ action: "render-end", target: "complete" });
      }
    });
  });

  for (const target of renderEndTargets) {
    test(`composer.unfinished-line-fake-${target}`, {
      tag: ["@composer", "@messages", "@isolated", "@contracts"],
    }, async ({ isolatedState: state, page }, info) => {
      const { session, messageID, partID } = await state.observe<{
        session: string;
        messageID: string;
        partID: string;
      }>();
      const socket = await wire(page);
      await page.goto(`${state.url}/#/local/${session}`);
      await expect.poll(async () =>
        (await state.observe<{ subscribed: boolean }>()).subscribed
      ).toBe(true);
      const params = { lease: state.lease.lease };
      await state.controller.call("scenario", {
        ...params,
        action: "render-start",
      });
      const row = page.locator(`[data-message="${messageID}"] .otk-text`);
      await state.controller.call("scenario", {
        ...params,
        action: "render-step",
        text: terminalText(target),
      });
      const end = async () => {
        await state.controller.call("scenario", {
          ...params,
          action: "render-end",
          target,
        });
      };
      if (target === "owner-loss") {
        await observeOwnerLoss(
          row,
          info,
          socket,
          session,
          messageID,
          partID,
          end,
        );
      } else {
        await observeTerminal(
          row,
          info,
          socket,
          session,
          messageID,
          target,
          end,
        );
      }
    });
  }
});
