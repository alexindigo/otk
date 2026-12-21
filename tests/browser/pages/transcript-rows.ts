// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator } from "@playwright/test";

/** D85: In a settled, nonempty transcript, row wrappers and spacers are not content. */
export function transcriptRowViolations(pane: Locator): Promise<string[]> {
  return pane.evaluate((pane) => {
    const list = pane.querySelector(
      '[role="list"][aria-label="Transcript messages"]',
    );
    if (!list) return ["Missing transcript list"];
    if (!pane.clientWidth || !pane.clientHeight) {
      return ["Missing transcript viewport"];
    }

    const bounds = pane.getBoundingClientRect();
    const left = bounds.left + pane.clientLeft;
    const top = bounds.top + pane.clientTop;
    const right = left + pane.clientWidth;
    const bottom = top + pane.clientHeight;
    const inView = (box: DOMRect) =>
      box.right > left && box.left < right && box.top < bottom &&
      (box.height === 0 ? box.top >= top : box.bottom > top);
    const visible = (node: Element) =>
      node.checkVisibility({ opacityProperty: true, visibilityProperty: true });

    const violations: string[] = [];
    let contentInView = false;
    for (const row of Array.from(list.children)) {
      const key = row.getAttribute("data-virtual-key");
      if (key === null) continue; // Spacer.
      if (!row.getClientRects().length) {
        violations.push(`Empty transcript row: ${key}`);
        continue;
      }
      // Offscreen pins are not part of this viewport sample.
      if (!inView(row.getBoundingClientRect())) continue;

      let hasContent = false;
      const include = (rects: DOMRectList) => {
        for (const rect of Array.from(rects)) {
          if (rect.width <= 0 || rect.height <= 0) continue;
          hasContent = true;
          if (inView(rect)) contentInView = true;
        }
      };
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let text; (text = walker.nextNode());) {
        if (
          !text.textContent?.trim() || !text.parentElement ||
          !visible(text.parentElement)
        ) continue;
        range.selectNodeContents(text);
        include(range.getClientRects());
      }
      // Certain rows can consist of media or a control without literal text.
      const nonText = row.querySelectorAll(
        "img, video, canvas, hr, button, [role=button], svg[role=img]",
      );
      for (const element of Array.from(nonText)) {
        if (visible(element)) include(element.getClientRects());
      }
      if (!hasContent) violations.push(`Empty transcript row: ${key}`);
    }
    if (!contentInView) {
      violations.push("No transcript row content in viewport");
    }
    return violations;
  });
}
