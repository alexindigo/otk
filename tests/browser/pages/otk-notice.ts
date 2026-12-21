// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import { expect } from "../fixtures/evidence.ts";

type NoticeText = string | RegExp;

/** The D87 owner exposes identity, kind and lifetime on the delivered card.
 * The Details disclosure carries the full safe copy, not the clipped preview. */
export async function expectOtkNotice(page: Page, notice: {
  title: NoticeText;
  text?: string;
  kind: "error" | "warning" | "conflict" | "info" | "server";
  lifetime: "sticky" | "timed";
  reason?: NoticeText;
  summaryOnlyReason?: NoticeText;
  recovery?: NoticeText;
  inspectDetails?: (details: Locator) => Promise<void>;
}) {
  const title = page.locator(".otk-toast-title").and(
    page.getByText(notice.title, { exact: true }),
  );
  let card = page.getByRole("region", { name: "Notifications", exact: true })
    .locator(".otk-toast").filter({ has: title });
  if (notice.text) card = card.filter({ hasText: notice.text });
  await expect(card).toHaveCount(1);
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("data-note", /\S/);
  await expect(card).toHaveAttribute("data-kind", notice.kind);
  await expect(card).toHaveAttribute("data-lifetime", notice.lifetime);
  const close = card.getByRole("button", {
    name: "Dismiss notification",
    exact: true,
  });
  await expect(close).toBeVisible();
  await expect(close).toBeEnabled();
  await expect(close.locator("svg")).toBeVisible();
  const trigger = card.getByRole("button", { name: "Details", exact: true });
  if (notice.summaryOnlyReason) {
    await expect(
      card.locator(".otk-toast-preview").getByText(notice.summaryOnlyReason, {
        exact: true,
      }),
    ).toBeVisible();
    await expect(trigger).toHaveCount(0);
  }
  if (notice.reason || notice.recovery || notice.inspectDetails) {
    const id = await trigger.getAttribute("aria-controls");
    expect(id).toBeTruthy();
    const details = page.locator(`[id=${JSON.stringify(id)}]:popover-open`);
    await trigger.click();
    if (notice.reason) {
      await expect(details.getByText(notice.reason, { exact: true }))
        .toBeVisible();
    }
    if (notice.recovery) {
      await expect(details.getByText(notice.recovery, { exact: true }))
        .toBeVisible();
    }
    await notice.inspectDetails?.(details);
    await trigger.click();
    await expect(details).toHaveCount(0);
  }
  return { card, close, trigger };
}

/** Local causes stay diagnostic-only; the card gives a public outcome. */
export async function expectBrowserOperationDiagnostic(
  page: Page,
  title: NoticeText,
  privateCause: NoticeText,
  inspectDetails?: (details: Locator) => Promise<void>,
) {
  const reason = "OTK couldn't complete this action.";
  const notice = await expectOtkNotice(page, {
    title,
    reason,
    kind: "error",
    lifetime: "sticky",
    inspectDetails: async (details) => {
      await expect(details.getByText("Diagnostic ID", { exact: true }))
        .toBeVisible();
      await expect(details.locator(".otk-failure-diagnostic code")).toHaveText(
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
      );
      await expect(details).not.toContainText(privateCause);
      await expect(details).not.toContainText("OTK has no further details");
      await expect(details).not.toContainText("A diagnostic ID is available.");
      await inspectDetails?.(details);
    },
  });
  await expect(notice.card).not.toContainText(privateCause);
  await expect(
    notice.card.locator(".otk-toast-preview").getByText(reason, {
      exact: true,
    }),
  ).toBeVisible();
  return notice;
}
