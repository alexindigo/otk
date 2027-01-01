// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { captureHeap, heapPort } from "../fixtures/heap.ts";
import { wire } from "../fixtures/wire.ts";
import { messageHeapRetention } from "../../support/message-heap-analysis.ts";
import type { EntityState, MessagePage } from "@otk/protocol";

test.use({ profile: "messages-temperature" });

test("scale.retained-tail-is-released-on-acknowledgement", {
  tag: ["@scale"],
}, async ({ browser, isolatedState: state }, info) => {
  test.setTimeout(240_000);
  const marker = "D82 retained body canary";
  const seed = (title: string, messages: string[]) =>
    state.native<{ id: string }>(
      "/session",
      "POST",
      {
        title,
        messages: messages.map((text) => ({ parts: [{ type: "text", text }] })),
      },
    );
  const home = await seed("Active view", ["Still looking at Active view"]);
  const source = await seed(
    "Supervised tail",
    Array.from(
      { length: 55 },
      (_, i) => `${marker} ${i} ${i < 53 ? "c".repeat(4096) : "visible tail"}`,
    ),
  );
  // The default evidence fixture keeps every wire publication in a test Map.
  // A dedicated measurement context never installs that instrumentation.
  const context = await browser.newContext();
  const page = await context.newPage();
  const socket = await wire(page);
  await page.goto(`${state.url}/#/local/${home.id}`);
  await expect(page.locator(".otk-message-flow")).toContainText(
    "Still looking at Active view",
  );
  const port = await heapPort(context, page);
  const measures: unknown[] = [];
  try {
    for (let cycle = 0; cycle < 10; cycle++) {
      const start = socket.sent.length, rx = socket.received.length;
      const output = `Retain then acknowledge ${cycle}`;
      await state.queue([output]);
      await state.native(`/session/${source.id}/prompt_async`, "POST", {
        agent: "build",
        model: { providerID: "fake", modelID: "scripted" },
        parts: [{ type: "text", text: output }],
      });
      const pages = () => {
        const keys = new Set(
          socket.sent.slice(start).filter(({ frame }) =>
            frame.method === "session.messages" &&
            frame.params?.sessionID === source.id
          ).map(({ frame }) => frame.ref!.key),
        );
        return socket.received.slice(rx).flatMap((frame) => {
          if (frame.t !== "request.result" || !keys.has(frame.ref?.key ?? "")) {
            return [];
          }
          const outcome = frame.outcome as {
            ok: boolean;
            result?: MessagePage;
          };
          return outcome.ok && outcome.result?.items ? [outcome.result] : [];
        });
      };
      await expect.poll(() =>
        new Set(pages().flatMap((p) => p.items.map((m) => m.id))).size
      ).toBeGreaterThanOrEqual(50);
      const retained = messageHeapRetention(
        await captureHeap(
          port,
          info.outputPath(`retained-${cycle}.heapsnapshot`),
        ),
        source.id,
        marker,
      );
      expect(retained.messageRecords).toBeGreaterThanOrEqual(50);
      const bodyReads = pages().length;
      let finished: EntityState | undefined;
      const sourceKey = `session:${source.id}`;
      await expect.poll(() => {
        for (const frame of socket.received.slice(rx)) {
          if (frame.t !== "inbox.entities") continue;
          const entity = (frame.entities as
            | Record<string, EntityState>
            | undefined)?.[sourceKey];
          if (entity && entity.kind === "session" && entity.id === source.id) {
            finished = entity.state === "finished" ? entity : undefined;
          }
        }
        return finished?.terminal ?? 0;
      }).toBeGreaterThan(0);
      // Match the same published run as the shell, without opening the source.
      const { terminal, runID } = finished!;
      // An earlier unsubscribe can belong to a readmission during this run.
      // Sample only after the acknowledgement releases the retained lifetime.
      const beforeAck = socket.sent.length;
      const receipt = await state.product("sessions.seen", {
        sessionID: source.id,
        terminal: terminal!,
        ...(runID ? { runID } : {}),
      });
      expect(receipt).toBe(terminal);
      await expect.poll(() =>
        socket.sent.slice(beforeAck).some(({ frame }) =>
          frame.t === "unsubscribe" && frame.sessionID === source.id
        )
      ).toBe(true);
      await expect(page.locator(".otk-message-flow")).not.toContainText(marker);
      const cooled = messageHeapRetention(
        await captureHeap(
          port,
          info.outputPath(`cooled-${cycle}.heapsnapshot`),
        ),
        source.id,
        marker,
      );
      expect(cooled.messageRecords).toBe(0);
      expect(cooled.sourceStrings).toBe(0);
      expect(cooled.retainedBytes).toBe(0);
      expect(pages().length).toBe(bodyReads);
      const result = {
        cycle,
        bodyReads,
        retained: retained.retainedBytes,
        records: retained.messageRecords,
        cooled: cooled.retainedBytes,
      };
      measures.push(result);
      console.info("D82 heap", result);
    }
  } finally {
    await port.close();
    await context.close();
    await info.attach("retained-and-cooled", {
      body: JSON.stringify(measures),
      contentType: "application/json",
    });
  }
});
