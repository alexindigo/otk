// SPDX-License-Identifier: LGPL-3.0-only
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";

test("messages.paint-witness", { tag: ["@messages", "@isolated"] }, async ({
  isolatedState: state,
  page,
}, info) => {
  const text = "Fixture message body must not enter the paint witness";
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Transcript paint witness",
    messages: [{ parts: [{ type: "text", text }] }],
  });
  const frames = await wire(page);
  // Force zero intersecting row boxes without a production test seam and
  // without touching the acquired projection or the native connection.
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.id = "paint-witness-fault";
      style.textContent =
        ".otk-message-flow [data-virtual-key] { display: none !important; }";
      document.head.append(style);
    });
  });
  await openSession(state, page, session.id);
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  await expect(transcript.locator(".otk-message-flow"))
    .toHaveAttribute("data-message-count", /^[1-9]\d*$/);
  const failed = transcript.getByText("Messages couldn't be shown", {
    exact: true,
  });
  const show = transcript.getByRole("button", {
    name: "Show messages",
    exact: true,
  });
  await expect(failed).toBeVisible();
  await expect(show).toBeVisible();

  const log = join(
    state.controller.root,
    `sidecar-${new URL(state.url).port}.log`,
  );
  const entries = async () =>
    (await readFile(log, "utf8")).split("\n").filter((line) =>
      line.includes("Transcript paint invariant violated") &&
      line.includes(session.id)
    );
  await expect.poll(entries).toHaveLength(1);
  const [entry] = await entries();
  expect(entry).toContain('"temperature":"screen"');
  expect(entry).toContain('"messageCount":1');
  expect(entry).toContain('"groupedKeysCount":1');
  expect(entry).toContain('"virtualRange":');
  expect(entry).toContain('"scrollTop":');
  expect(entry).not.toContain(text);
  await info.attach("journal-witness", {
    body: entry,
    contentType: "text/plain",
  });
  await show.focus();
  await info.attach("paint-fallback", {
    body: await page.screenshot(),
    contentType: "image/png",
  });

  // A second browser lifetime on the same sidecar must not log twice.
  const reports = () =>
    frames.sent.filter(({ frame }) => frame.t === "transcript.paint-failed")
      .length;
  await expect.poll(reports).toBe(1);
  await page.reload();
  await expect(failed).toBeVisible();
  await expect.poll(reports).toBe(2);

  await page.locator("#paint-witness-fault").evaluate((style) =>
    style.remove()
  );
  const reads = () =>
    frames.sent.filter(({ frame }) => frame.method === "session.messages")
      .length;
  const before = reads();
  await show.click();
  await expect(transcript.getByText(text, { exact: true })).toBeInViewport();
  await expect(failed).toHaveCount(0);
  expect(reads()).toBe(before);
  expect(await entries()).toHaveLength(1);
});
