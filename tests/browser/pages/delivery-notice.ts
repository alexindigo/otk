// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator } from "@playwright/test";
import { expect } from "../fixtures/evidence.ts";

export async function deliveryNoticeAction(bubble: Locator, name: string) {
  const inline = bubble.getByRole("button", { name, exact: true });
  const more = bubble.getByRole("button", {
    name: "More actions",
    exact: true,
  });
  await expect(inline.or(more).first()).toBeVisible();
  if (await inline.isVisible()) return inline;
  await more.click();
  return bubble.page().getByRole("menuitem", { name, exact: true });
}
