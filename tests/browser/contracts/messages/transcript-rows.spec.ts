// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { transcriptRowViolations } from "../../pages/transcript-rows.ts";

test.use({ profile: "contract-messages-window" });

const transcript = (rows: string) => `
  <section role="region" aria-label="Transcript" style="height:180px;overflow:auto">
    <div role="list" aria-label="Transcript messages">
      <div aria-hidden="true" style="height:12px"></div>
      ${rows}
    </div>
  </section>
`;
const acceptedRows = `
  <div data-virtual-key="reply">A visible reply
    <div data-virtual-key="nested"></div>
  </div>
  <div data-virtual-key="control">
    <button aria-label="Open record">
      <svg aria-hidden="true" width="12" height="12"><path d="M2 6h8" stroke="currentColor"/></svg>
    </button>
  </div>
`;
const emptyRow = `
  <div data-virtual-key="empty-template" style="height:32px">
    <span> </span><span style="visibility:hidden">Not presented</span>
  </div>
`;

test("messages.d85-rejects-empty-transcript-row-templates", {
  tag: ["@messages", "@contracts"],
}, async ({ page }) => {
  const pane = page.getByRole("region", { name: "Transcript", exact: true });
  await page.setContent(transcript(acceptedRows));
  expect(await transcriptRowViolations(pane)).toEqual([]);

  // An empty template beside a real reply is still a failure, whether it
  // retains estimated geometry or collapses to zero height.
  await page.setContent(transcript(
    acceptedRows + emptyRow + '<div data-virtual-key="zero-height"></div>' +
      '<div data-virtual-key="collapsed" style="display:none"></div>',
  ));
  expect(await transcriptRowViolations(pane)).toEqual([
    "Empty transcript row: empty-template",
    "Empty transcript row: zero-height",
    "Empty transcript row: collapsed",
  ]);

  await page.setContent(transcript(emptyRow));
  expect(await transcriptRowViolations(pane)).toEqual([
    "Empty transcript row: empty-template",
    "No transcript row content in viewport",
  ]);
});

test("messages.quiet-completion-page-keeps-older-history-reachable", {
  tag: ["@messages", "@contracts"],
}, async ({ isolatedState: state, page }) => {
  await state.product("prefs.set", { key: "expandRecords", value: false });
  const capture = await wire(page);
  capture.hold((frame, request) =>
    request?.method === "session.messages" && !!request.params?.before &&
    (frame.t === "load.chunk" || frame.t === "request.result")
  );
  await openSession(state, page, "tstv1-quiet-completion");
  const pane = page.getByRole("region", { name: "Transcript", exact: true });
  const source = pane.locator("[data-message-count]");
  const list = pane.getByRole("list", { name: "Transcript messages" });
  const completion = list.getByRole("button", { name: "Completion details" });
  const older = pane.getByRole("button", { name: "Load older messages" });
  const prompt = pane.getByText("Earlier conversation behind the cursor");
  await expect(source).toHaveAttribute("data-message-count", /^[1-9]\d*$/);
  const initialSourceCount = Number(
    await source.getAttribute("data-message-count"),
  );
  await expect(list.locator(":scope > [data-virtual-key]")).toHaveCount(0);
  await expect(source).toHaveAttribute("data-renderable-row-count", "0");
  await expect(prompt).toHaveCount(0);
  await expect(older).toHaveCount(0);
  await expect.poll(() => capture.held.length).toBeGreaterThan(0);
  capture.release();
  await expect(prompt).toBeInViewport();
  const finalSourceCount = (await source.getAttribute("data-message-count"))!;
  expect(Number(finalSourceCount)).toBeGreaterThan(initialSourceCount);
  await expect(source).toHaveAttribute("data-renderable-row-count", "1");
  await expect(older).toHaveCount(0);
  await expect.poll(() => transcriptRowViolations(pane)).toEqual([]);

  await state.product("prefs.set", { key: "expandRecords", value: true });
  await expect(completion).toBeInViewport();
  await expect(source).toHaveAttribute("data-renderable-row-count", "2");
  await state.product("prefs.set", { key: "expandRecords", value: false });
  await expect(completion).toHaveCount(0);
  await expect(source).toHaveAttribute("data-renderable-row-count", "1");
  await expect(source).toHaveAttribute("data-message-count", finalSourceCount);
  await expect(prompt).toBeInViewport();
});
