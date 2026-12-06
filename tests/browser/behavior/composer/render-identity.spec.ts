// SPDX-License-Identifier: LGPL-3.0-only
import type { OutboxItem } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt, settledNativeReply } from "../../pages/transcript.ts";

test.use({ profile: "revert-native" });

test("composer.ledger-events-preserve-other-rendered-records", {
  tag: ["@composer", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Busy transcript identity",
  });
  const { id: helper } = await state.native<{ id: string }>(
    "/session",
    "POST",
    {
      title: "Independent helper",
      parentID: id,
    },
  );
  await page.setViewportSize({ width: 1600, height: 1400 });
  const frames = await wire(page);
  await page.addInitScript(
    `globalThis.renderWitness = (${mutationWitness})();`,
  );
  await openSession(state, page, id);
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  for (
    const [input, output] of [
      ["Read the project instructions", "The project instructions are clear."],
      ["Review the source boundaries", "The source boundaries are documented."],
    ]
  ) {
    await state.queue([output]);
    await prompt(page, input);
    await settledNativeReply(state, id, output);
    await expect(transcript.getByText(output, { exact: true })).toBeVisible();
  }
  const providerSaw = (text: string) =>
    expect.poll(async () => {
      const { requests } = await state.observe<{ requests: unknown[] }>({
        fields: ["requests"],
      });
      return receivedPrompt(requests, text);
    }).toBe(true);

  const held = await state.queue(["The current work is complete."], "held");
  const running = "Keep checking the current work";
  await prompt(page, running);
  await providerSaw(running);
  const helperText = "Verify the source boundaries independently";
  const helperAnswer = "Independent verification complete.";
  const childWork = await state.queue([helperAnswer], "held");
  await state.native(`/session/${helper}/prompt_async`, "POST", {
    model: { providerID: "fake", modelID: "scripted" },
    parts: [{ type: "text", text: helperText }],
  });
  await providerSaw(helperText);

  const a = "Queue the next review", b = "Queue a final review after that";
  const rows = [a, b].map((text) =>
    transcript.locator("[data-message][data-role=user]").filter({
      hasText: text,
    })
  );
  await prompt(page, a);
  await expect(rows[0].getByText(/^(Waiting in|Sends when)/)).toBeVisible();
  await prompt(page, b);
  await expect(
    rows[1].getByText(/^(Waiting in|Sends when|Waiting for an earlier)/),
  )
    .toBeVisible();
  const ids = await Promise.all(
    rows.map((row) => row.getAttribute("data-message")),
  );
  const readItems = () => (frames.received.filter((frame) =>
    frame.t === "session.outbox" && frame.sessionID === id
  ).at(-1)?.items as OutboxItem[] | undefined);
  await expect.poll(() =>
    readItems()?.map((item) => item.messageID)
  ).toEqual(
    expect.arrayContaining(ids),
  );
  await page.evaluate(
    (target) => globalThis.renderWitness.start(target!),
    ids[1],
  );
  await state.release(childWork.gate);
  await settledNativeReply(state, helper, helperAnswer);
  const v2 = state.controller.info!.version === "2.2.6";
  if (v2) {
    await state.native(`/session/${id}/synthetic`, "POST", {
      text: "Helper completion: no source boundary violations.",
    });
  }
  const now = Date.now();
  frames.fault({
    t: "digest.progress",
    values: [{
      generation: "busy-session-digest",
      phase: "summaries",
      eligible: 20,
      completed: 5,
      queued: 15,
      chunks: 2,
      messages: 40,
      activeMs: 1500,
      started: now - 1500,
      advanced: now,
    }],
  });
  await expect(page.locator(".otk-shell-progress")).toContainText(
    "Indexing sessions",
  );
  const items = readItems()!;
  const affected = items.find(({ messageID }) => messageID === ids[1])!;
  const before = await page.evaluate(() => globalThis.renderWitness.snapshot());
  await page.screenshot({ path: info.outputPath("busy-before.png") });
  // All natural traffic is still captured above. Isolate the scripted burst
  // from unrelated helper/session lifecycle changes, then replay held bytes.
  frames.hold(() => true);
  await page.evaluate(
    (target) => globalThis.renderWitness.start(target!),
    ids[1],
  );
  const burst = 12;
  for (let index = 0; index < burst; index++) {
    // Replay a full ledger snapshot, as the server does, changing one record.
    const state: OutboxItem["state"] = index % 2 === 0
      ? { phase: "waiting", reason: "consent" }
      : { phase: "waiting", reason: "earlier-prompt" };
    frames.fault({
      t: "session.outbox",
      sessionID: id,
      items: items.map((item) => item === affected ? { ...item, state } : item),
    });
    await expect(rows[1].getByText(
      index % 2 === 0
        ? /Earlier conversation not saved/
        : /Waiting for an earlier prompt/,
    )).toBeVisible();
  }
  const after = await page.evaluate(() => globalThis.renderWitness.finish());
  await page.screenshot({ path: info.outputPath("busy-after.png") });
  const updates = after.frames;
  const evidence = JSON.stringify(
    { before, updates, final: after.identity },
    null,
    2,
  );
  console.log(
    `render identity: ${
      JSON.stringify({ before, updates, final: after.identity })
    }`,
  );
  await info.attach("wire-mutations", {
    body: evidence,
    contentType: "application/json",
  });
  frames.release();
  if (v2) await state.queue(["The notification was acknowledged."]);
  await state.queue(["The next review finished."]);
  const final = "The final review finished.";
  await state.queue([final]);
  await state.release(held.gate);
  await settledNativeReply(state, id, final);
  expect(updates.map(({ type }) => type)).toEqual(
    Array(burst).fill("session.outbox"),
  );
  expect(
    updates.flatMap(({ changes }) => changes).filter(({ outside }) => outside),
  )
    .toEqual([]);
  expect(after.identity).toEqual({
    shell: true,
    sidebar: true,
    list: true,
    rows: [],
  });
});

declare global {
  // Installed before the app attaches its WebSocket message handler.
  var renderWitness: ReturnType<typeof mutationWitness>;
}

function mutationWitness() {
  const shell = ".otk-app";
  const sidebar = ".otk-right-panel";
  const list = '[aria-label="Transcript messages"]';
  const row = `${list} > [data-virtual-key]`;
  type Change = {
    scope: string;
    node: string;
    added: number;
    removed: number;
    outside: boolean;
  };
  type Wire = { type: string; changes: Change[] };
  let current: Wire | undefined;
  let observer: MutationObserver | undefined;
  let target: Element | null;
  let owned: WeakSet<Node>;
  let anchors: ReturnType<typeof roots>;
  const frames: Wire[] = [];
  function roots() {
    return {
      shell: document.querySelector(shell),
      sidebar: document.querySelector(sidebar),
      list: document.querySelector(list),
      rows: Array.from(document.querySelectorAll(row)),
    };
  }
  function count(nodes: NodeList) {
    return Array.from(nodes).reduce(
      (sum, node) =>
        sum +
        (node instanceof Element ? 1 + node.querySelectorAll("*").length : 0),
      0,
    );
  }
  function record(records: MutationRecord[]) {
    const wire = current;
    if (!wire) return;
    // Removed parents still own their descendants. Record ownership before
    // counting nested removals, which may target an already detached node.
    for (const mutation of records) {
      if (!owned.has(mutation.target) && !target?.contains(mutation.target)) {
        continue;
      }
      for (const node of Array.from(mutation.addedNodes)) {
        owned.add(node);
        if (node instanceof Element) {
          for (const child of Array.from(node.querySelectorAll("*"))) {
            owned.add(child);
          }
        }
      }
    }
    for (const mutation of records) {
      if (!(mutation.target instanceof Element)) continue;
      const removed = count(mutation.removedNodes);
      const added = count(mutation.addedNodes);
      if (!removed && !added) continue;
      const node = mutation.target;
      const owner = node.closest("[data-message]");
      wire.changes.push({
        scope: owner?.getAttribute("data-message") ??
          (node.closest(list)
            ? "transcript"
            : node.closest(sidebar)
            ? "sidebar"
            : node.tagName),
        node: [node, node.parentElement, node.parentElement?.parentElement]
          .map((element) => element?.getAttribute("class") || element?.tagName)
          .join(" < "),
        outside: !owned.has(node) && !target?.contains(node),
        removed,
        added,
      });
    }
  }
  const Socket = globalThis.WebSocket;
  globalThis.WebSocket = class extends Socket {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      this.addEventListener("message", ({ data }) => {
        if (
          !observer || !this.url.endsWith("/ws") || typeof data !== "string"
        ) return;
        record(observer.takeRecords());
        current = { type: JSON.parse(data).t, changes: [] };
        frames.push(current);
      });
    }
  };
  function snapshot() {
    record(observer?.takeRecords() ?? []);
    const now = roots();
    return {
      frames,
      identity: {
        shell: anchors.shell === now.shell,
        sidebar: anchors.sidebar === now.sidebar,
        list: anchors.list === now.list,
        rows: anchors.rows.filter((node) => !now.rows.includes(node))
          .map((node) => node.getAttribute("data-virtual-key")),
      },
    };
  }
  return {
    start(message: string) {
      observer?.disconnect();
      current = undefined;
      frames.length = 0;
      anchors = roots();
      target = document.querySelector(
        `[data-message="${CSS.escape(message)}"]`,
      );
      if (
        !target || !anchors.shell || !anchors.sidebar || !anchors.list ||
        anchors.rows.length < 5
      ) {
        throw new Error(
          `Busy transcript roots not mounted: ${anchors.rows.length} rows`,
        );
      }
      owned = new WeakSet([
        target,
        ...Array.from(target.querySelectorAll("*")),
      ]);
      observer = new MutationObserver(record);
      observer.observe(document.body, { childList: true, subtree: true });
    },
    snapshot,
    finish() {
      const result = snapshot();
      observer?.disconnect();
      observer = undefined;
      return result;
    },
  };
}
