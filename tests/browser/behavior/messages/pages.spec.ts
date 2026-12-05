// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import {
  openWork,
  prompt,
  revealAcquired,
  scrollTranscript,
  settledNativeReply,
  wheelTranscript,
} from "../../pages/transcript.ts";
import type { Page } from "@playwright/test";
import type { MessagePage } from "@otk/protocol";
test.use({ profile: "messages-tools" });

function holdOlderPages(capture: Awaited<ReturnType<typeof wire>>, id: string) {
  capture.hold((frame, request) => {
    // Chunk frames name the request separately from terminal results.
    const key = frame.ref?.key ?? (frame.request as Frame["ref"])?.key;
    const source = request ??
      capture.sent.find(({ frame }) =>
        key !== undefined && frame.ref?.key === key
      )?.frame;
    return source?.method === "session.messages" &&
      source.params?.sessionID === id && !!source.params?.before;
  });
}

function pageBody(frame: Frame): MessagePage | undefined {
  const body = frame.t === "load.chunk"
    ? (frame.data as { page?: MessagePage } | undefined)?.page
    : (frame.outcome as { result?: MessagePage } | undefined)?.result;
  if (body?.items?.length) return body;
}

async function waitForHeldPage(capture: Awaited<ReturnType<typeof wire>>) {
  await expect.poll(() => capture.held.some(({ frame }) => !!pageBody(frame)), {
    message: "native older page body is waiting at the wire gate",
  }).toBe(true);
}

test("messages.native-newest10-offpage-undo-cursors-live-reload", {
  tag: ["@messages", "@revert"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Cursor continuity review",
    messages: Array.from(
      { length: 12 },
      (_, i) => ({ parts: [{ type: "text", text: `Earlier prompt ${i}` }] }),
    ),
  });
  for (let i = 0; i < 11; i++) {
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: {
        name: "bash",
        input: { command: `printf 'step-${i}'`, description: `Read step ${i}` },
      },
    });
  }
  const answer = "The cursor keeps every earlier step.";
  const input = "Boundary prompt outside newest ten";
  await state.queue([answer]);
  // Admission is bounded by one native request; the eleven tool calls are not.
  await state.native(`/session/${session.id}/prompt_async`, "POST", {
    agent: "build",
    model: { providerID: "fake", modelID: "scripted" },
    parts: [{ type: "text", text: input }],
  });
  await settledNativeReply(state, session.id, answer);
  await page.setViewportSize({ width: 1280, height: 900 });
  const capture = await wire(page);
  await openSession(state, page, session.id);
  await expect(page.locator(".otk-message-flow")).toContainText(
    "The cursor keeps every earlier step.",
  );
  const newest = await state.product("session.messages", {
    sessionID: session.id,
  }) as MessagePage;
  // Decision 1 keeps idle visible in its native slot instead of omitting it.
  const v2 = state.controller.info!.version.startsWith("2.");
  expect(newest.items).toHaveLength(10);
  expect(newest.items.filter((m) => m.role === "assistant")).toHaveLength(
    v2 ? 9 : 10,
  );
  const contexts = newest.items.filter((m) => m.role === "context");
  expect(contexts).toHaveLength(v2 ? 1 : 0);
  if (v2) {
    expect(
      contexts[0].parts.some((p) =>
        p.kind === "external" && p.name === "opencode-v2/idle"
      ),
    ).toBe(true);
  }
  expect(newest.prompt).toBeTruthy();
  expect(newest.items.some((m) => m.id === newest.prompt!.id)).toBe(false);
  expect(newest.prompt!.model).toEqual({ provider: "fake", model: "scripted" });
  expect(newest.prompt!.agent).toBe("build");
  expect(newest.older).toBeTruthy();
  await expect(page.locator(".otk-composer-agent:not([inert] *)")).toHaveText(
    "Build",
  );
  await expect(page.locator(".otk-composer-model-name:not([inert] *)"))
    .toContainText(
      "scripted",
    );
  const requests = capture.sent.filter(({ frame }) =>
    frame.method === "session.messages"
  );
  expect(requests.length).toBeGreaterThanOrEqual(1);
  expect(requests.every(({ frame }) => !("limit" in frame.params!))).toBe(true);
  await prompt(page, "/undo");
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  await expectPrompt(promptBox(page), "Boundary prompt outside newest ten");
  await expect(page.locator(".otk-revert-group")).toHaveAttribute(
    "data-boundary",
    newest.prompt!.id,
  );
  await page.locator(".otk-revert-group .otk-record-group-toggle").click();
  await expect(page.locator(".otk-revert-group .otk-record-group-toggle"))
    .toHaveAttribute(
      "aria-expanded",
      "true",
    );
  await page.locator(".otk-revert-restore").click();
  await expect(page.locator(".otk-revert-group")).toHaveCount(0);
  // Opening the revert group leaves reader-follow off. Acquire the restored
  // tail through the same scroll input a reader uses before inspecting it.
  await scrollTranscript(page, true);
  await expect(page.locator(".otk-message-flow")).toContainText(
    "The cursor keeps every earlier step.",
  );
  // Exercise the ordering where the reader reaches the top before the older
  // bodies arrive. Gate only the original before-cursor frames on reload.
  holdOlderPages(capture, session.id);
  await page.reload();
  await expect(page.locator(".otk-message-flow")).toContainText(
    "The cursor keeps every earlier step.",
  );
  await waitForHeldPage(capture);
  // D122 paints the held D82 window on reload before the older page lands.
  await expect(page.locator(".otk-message-flow")).toHaveAttribute(
    "data-message-count",
    "20",
  );
  // A gesture still expresses reader intent when the newest ten fit at zero.
  await wheelTranscript(page, -120);
  await scrollTranscript(page, false);
  capture.release();
  // With D122's held window, scroll to the acquired boundary to read it.
  await revealAcquired(page, `[data-message="${newest.prompt!.id}"]`);
  await expect(page.locator(".otk-message-flow")).toContainText(
    "Boundary prompt outside newest ten",
  );
  expect(
    capture.sent.some(({ frame }) =>
      frame.method === "session.messages" && !!frame.params?.before
    ),
  ).toBe(true);
  await state.controller.call("queueScript", {
    lease: state.lease.lease,
    chunks: ["A fresh ", "stream remains ", "aligned."],
    delay: 100,
  });
  await prompt(page, "Continue with a short reply");
  const fresh = await settledNativeReply(
    state,
    session.id,
    "A fresh stream remains aligned.",
  );
  await revealAcquired(page, `[data-message="${fresh}"]`);
  await expect(page.locator(".otk-message-flow")).toContainText(
    "A fresh stream remains aligned.",
  );
  await expect(page.locator(`[data-session="${session.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  await page.reload();
  await expect(page.locator(".otk-message-flow")).toContainText(
    "A fresh stream remains aligned.",
  );
  await page.setViewportSize({ width: 800, height: 700 });
  await page.getByRole("button", { name: "Collapse projects", exact: true })
    .click();
  await page.getByRole("button", { name: "Collapse right panel", exact: true })
    .click();
  await expect.poll(() =>
    page.evaluate(() => {
      const a = document.querySelector(".otk-message-flow")!
          .getBoundingClientRect(),
        b = document.querySelector(".otk-composer-input")!
          .getBoundingClientRect();
      return Math.abs(a.left - b.left) <= 1 && Math.abs(a.right - b.right) <= 1;
    })
  ).toBe(true);
});

test("messages.native-early-page-prepend-keeps-reader-row", {
  tag: ["@messages"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Reader position across two prepends",
    // Three native pages: ten newest, ten earlier, and five at the head.
    messages: Array.from({ length: 25 }, (_, i) => ({
      parts: [{
        type: "text",
        text: `Reader prompt ${i}\n\nSecond paragraph of prompt ${i}.`,
      }],
    })),
  });
  await page.setViewportSize({ width: 1280, height: 680 });
  const capture = await wire(page);
  holdOlderPages(capture, session.id);
  // openSession waits for aria-busy=false, which can belong to the gated read.
  await page.goto(`${state.url}/#/local/${session.id}`);
  const flow = page.locator(".otk-message-flow");
  await expect(flow).toHaveAttribute("data-message-count", "10");
  await waitForHeldPage(capture);
  // Turn off tail-follow through reader input without reaching the top yet.
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await expect.poll(() =>
    page.locator(".otk-messages").evaluate((pane) => pane.scrollTop)
  ).toBeGreaterThan(120);
  await wheelTranscript(page, -120);

  for (const [before, after] of [[10, 20], [20, 25]]) {
    if (before !== 10) {
      await scrollTranscript(page, false);
      await waitForHeldPage(capture);
    }
    const witness = await watchPrepend(page, before, after, after === 25);
    expect(witness.key, `reader before ${before} -> ${after}`).toBeTruthy();
    if (before === 10) {
      expect(witness.top).toBeGreaterThan(1);
      expect(witness.end - witness.top).toBeGreaterThan(1);
    } else {
      expect(witness.top).toBe(0);
    }

    // Deliver this page unchanged and keep the gate armed for the next one.
    for (const { deliver } of capture.held.splice(0)) deliver();
    const samples = await page.evaluate(() =>
      (globalThis as PrependWindow).prependSamples
    );
    expect(samples.at(-1)?.count).toBe(after);
    for (const [index, sample] of samples.entries()) {
      const context = `${before} -> ${after}, frame ${index}: ${
        JSON.stringify(sample)
      }`;
      expect(sample.key, context).toBe(witness.key);
      expect(Math.abs(sample.y - witness.y), context).toBeLessThanOrEqual(1);
      expect(sample.sameRow, context).toBe(true);
    }
    expect(samples.at(-1)!.blank, `blank range after ${after} rows`)
      .toBeLessThanOrEqual(1);
  }
  await expect(page.getByRole("region", { name: "Transcript", exact: true }))
    .toHaveAttribute("aria-busy", "false");
  capture.release();
});

interface PrependFrame {
  count: number;
  key: string | null;
  y: number;
  top: number;
  end: number;
  blank: number;
  busy: string | null;
  sameRow: boolean;
}

type PrependWindow = typeof globalThis & {
  prependSamples: Promise<PrependFrame[]>;
};

/** Observe actual viewport intersections without scrolling, focusing or pinning rows. */
function watchPrepend(
  page: Page,
  before: number,
  after: number,
  final: boolean,
) {
  return page.evaluate(async ({ before, after, final }) => {
    const pane = document.querySelector<HTMLElement>(".otk-messages")!;
    const flow = pane.querySelector<HTMLElement>(".otk-message-flow")!;
    const anchor: { row?: HTMLElement } = {};
    const read = (): PrependFrame => {
      const bounds = pane.getBoundingClientRect();
      const visible = (rect: DOMRect) =>
        Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top);
      const list = flow.querySelector('[aria-label="Transcript messages"]');
      const row = Array.from(
        list?.querySelectorAll<HTMLElement>(":scope > [data-virtual-key]") ??
          [],
      ).find((row) => {
        // Row wrappers include trailing whitespace; only painted prompt
        // content can establish the first visible reading identity.
        const bubble = row.querySelector(".otk-user-bubble");
        return bubble && visible(bubble.getBoundingClientRect()) > 0;
      });
      const blank = Array.from(
        list?.querySelectorAll(":scope > .otk-virtual-space") ?? [],
        (spacer) => visible(spacer.getBoundingClientRect()),
      );
      const end = pane.scrollHeight - pane.clientHeight;
      const naturalEnd = Math.max(
        0,
        flow.getBoundingClientRect().bottom - bounds.top - pane.clientTop +
          pane.scrollTop - pane.clientHeight,
      );
      return {
        count: Number(flow.dataset.messageCount),
        key: row?.dataset.virtualKey ?? null,
        y: row?.getBoundingClientRect().top ?? 0,
        top: pane.scrollTop,
        end,
        blank: row
          ? Math.max(0, end - naturalEnd, ...blank)
          : pane.clientHeight,
        busy: pane.getAttribute("aria-busy"),
        sameRow: !anchor.row || row === anchor.row,
      };
    };
    // The posted task runs after the rendering callbacks, not midway through
    // an rAF turn in which the app may still commit its window/compensation.
    const painted = () =>
      new Promise<PrependFrame>((resolve) => {
        requestAnimationFrame(() => {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            channel.port1.close();
            channel.port2.close();
            resolve(read());
          };
          channel.port2.postMessage(null);
        });
      });
    await document.fonts.ready;
    let baseline = await painted(), stable = 0;
    while (stable < 2) {
      const sample = await painted();
      stable = sample.count === before && sample.key &&
          JSON.stringify(sample) === JSON.stringify(baseline)
        ? stable + 1
        : 0;
      baseline = sample;
    }
    anchor.row = Array.from(flow.querySelectorAll<HTMLElement>(
      '[aria-label="Transcript messages"] > [data-virtual-key]',
    )).find((row) => row.dataset.virtualKey === baseline.key);
    (globalThis as PrependWindow).prependSamples = (async () => {
      const samples: PrependFrame[] = [];
      let stable = 0, previous = baseline;
      while (stable < 2) {
        const sample = await painted();
        samples.push(sample);
        stable =
          sample.count === after && (!final || sample.busy === "false") &&
            JSON.stringify(sample) === JSON.stringify(previous)
            ? stable + 1
            : 0;
        previous = sample;
      }
      return samples;
    })();
    return baseline;
  }, { before, after, final });
}

test(
  "messages.native-102-step-ledger-offpage-copy",
  { tag: ["@load", "@messages"] },
  async ({ isolatedState: state, page }) => {
    test.setTimeout(180000);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Complete reply review",
    });
    const markers = Array.from(
      { length: 102 },
      (_, i) => `Projection step ${String(i).padStart(3, "0")}.`,
    );
    for (let i = 0; i < 101; i++) {
      await state.controller.call("queueScript", {
        lease: state.lease.lease,
        chunks: [markers[i]],
        tool: {
          name: "bash",
          input: { command: "true", description: `Inspect step ${i}` },
        },
      });
    }
    await state.queue([markers[101]]);
    await state.native(`/session/${session.id}/prompt_async`, "POST", {
      agent: "build",
      model: { providerID: "fake", modelID: "scripted" },
      parts: [{
        type: "text",
        text: "Read every step before copying the complete reply",
      }],
    });
    await expect.poll(
      () =>
        state.observe<{ requests: unknown[] }>().then((o) => o.requests.length),
      { timeout: 120000 },
    ).toBe(102);
    await expect.poll(() =>
      state.native<Record<string, unknown>>("/session/status").then((s) =>
        Object.keys(s).length
      )
    ).toBe(0);
    const capture = await wire(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.context().grantPermissions([
      "clipboard-read",
      "clipboard-write",
    ]);
    await openSession(state, page, session.id);
    await expect(page.locator(".otk-message-flow")).toContainText(markers[101]);
    await expect.poll(() =>
      page.evaluate(() => {
        const pane = document.querySelector(".otk-messages")!,
          v = pane.getBoundingClientRect(),
          source = Array.from(pane.querySelectorAll(".otk-text")).find((e) =>
            e.textContent === "Projection step 101."
          ),
          footer = pane.querySelector(
            "[data-role=assistant] .otk-message-footer",
          );
        if (!source || !footer) return false;
        const a = source.getBoundingClientRect(),
          z = footer.getBoundingClientRect();
        return a.bottom > v.top && a.top < v.bottom && z.top >= v.top &&
          z.bottom <= v.bottom + 1 &&
          pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
      })
    ).toBe(true);
    const trigger = page.locator(".otk-turn-usage > button");
    for (const method of ["layout.location", "sessions.seen"]) {
      await expect.poll(() => {
        const request = capture.sent.find(({ frame }) =>
          frame.method === method && frame.params?.sessionID === session.id
        )?.frame;
        return !!request &&
          capture.received.some((frame) =>
            frame.t === "request.result" &&
            frame.ref?.key === request.ref?.key &&
            (frame.outcome as { ok: boolean })?.ok
          );
      }).toBe(true);
    }
    // Rules 3/6 finish full-turn totals after request traffic yields to idle,
    // rather than requiring the digest to finish during active page acquisition.
    await expect(trigger).toContainText("102 model calls", { timeout: 30000 });
    expect(capture.sent.filter(({ frame }) => frame.method === "usage.get"))
      .toHaveLength(0);
    await expect(page.locator(".otk-composer-notice")).toHaveCount(0);
    const copy = page.locator('[data-message-command="reply.copy"]');
    await expect(copy).toBeDisabled();
    await expect(copy).toHaveAccessibleDescription(/Loading text\.\.\./);
    const beforeCopyFocus = capture.sent.length;
    // Exercise preparation alone. Letting focus scroll the transcript also
    // gives the normal paging owner a new reader range to acquire.
    await copy.evaluate((button: HTMLElement) =>
      button.focus({ preventScroll: true })
    );
    await expect(copy).toBeFocused();
    await expect(copy).toBeDisabled();
    expect(
      capture.sent.slice(beforeCopyFocus).filter(({ frame }) =>
        frame.method === "session.messages" ||
        frame.method === "history.messages"
      ),
    ).toHaveLength(0);
    const assistant = page.locator("[data-message][data-role=assistant]");
    const segments = assistant.getByRole("list", {
      name: "Reply segments",
      exact: true,
    });
    while (
      Number(await segments.getAttribute("data-acquired-count")) <
        markers.length
    ) {
      const count = await segments.getAttribute("data-acquired-count");
      await scrollTranscript(page, false);
      await wheelTranscript(page, -120);
      await expect(segments).not.toHaveAttribute("data-acquired-count", count!);
    }
    await scrollTranscript(page, true);
    await expect(copy).toBeEnabled();
    await trigger.hover();
    await expect(page.locator(".otk-usage-breakdown tbody tr")).toHaveCount(
      102,
    );
    const details = capture.sent.filter(({ frame }) =>
      frame.method === "usage.get"
    );
    expect(details).toHaveLength(1);
    expect(typeof details[0].frame.params?.turnID).toBe("string");
    await page.keyboard.press("Escape");
    await expect(page.locator(".otk-turn-usage :popover-open")).toHaveCount(0);
    await page.evaluate(() => {
      const write = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = (text) => {
        document.documentElement.dataset.copyGesture = String(
          globalThis.event?.type === "click" && globalThis.event.isTrusted &&
            navigator.userActivation.isActive,
        );
        return write(text);
      };
    });
    await copy.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(markers.join("\n\n"));
    await expect(page.locator("html")).toHaveAttribute(
      "data-copy-gesture",
      "true",
    );
    await expect(page.locator("[data-role=assistant] .otk-message-footer"))
      .toHaveCount(1);
    // D74 keeps the 102 prose segments separate from the bounded Work strip.
    await expect(assistant.getByRole("list", {
      name: "Reply segments",
      exact: true,
    })).toHaveAttribute("data-acquired-count", String(markers.length));
    await expect(assistant.locator(".otk-work-strip")).toHaveCount(1);
    if (state.controller.info!.version.startsWith("2.")) {
      const work = await openWork(assistant);
      await expect(work.locator('[data-tool="bash"]')).not.toHaveCount(0);
      await expect(work.getByText("Execution succeeded", { exact: true }))
        .toHaveCount(0);
      await page.getByRole("tab", { name: "Sessions", exact: true }).click();
      await expect(assistant.locator(".otk-work-strip")).not.toHaveAttribute(
        "aria-current",
        "true",
      );
    }
    expect(
      capture.sent.filter(({ frame }) => frame.method === "session.messages")
        .length,
    ).toBeGreaterThanOrEqual(11);
    await page.locator(".otk-message-content p").last().click({
      button: "right",
    });
    await page.getByRole("menuitem", {
      name: "Show usage breakdown",
      exact: true,
    }).click();
    await expect(page.locator(".otk-usage-breakdown tbody tr")).toHaveCount(
      102,
    );
    await page.keyboard.press("Escape");
    await expect(page.locator(".otk-turn-usage :popover-open")).toHaveCount(0);
    await page.setViewportSize({ width: 800, height: 700 });
    for (
      const name of ["Collapse projects", "Collapse right panel"]
    ) {
      if (
        await page.getByRole("button", { name, exact: true }).count()
      ) await page.getByRole("button", { name, exact: true }).click();
    }
    await expect.poll(() =>
      page.evaluate(() => {
        const a = document.querySelector(".otk-message-flow")!
            .getBoundingClientRect(),
          b = document.querySelector(".otk-composer-input")!
            .getBoundingClientRect();
        return Math.abs(a.left - b.left) <= 1 &&
          Math.abs(a.right - b.right) <= 1;
      })
    ).toBe(true);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      markers.join("\n\n"),
    );
  },
);
