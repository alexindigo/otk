// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Locator, type Page } from "@playwright/test";

export const promptBox = (page: Page) =>
  page.locator(".otk-prompt").getByRole("textbox", {
    name: /^(Prompt|Shell)$/,
    includeHidden: true,
  });

/** Full-prompt editing shares PromptText; pasted-text editing stays a textarea. */
export const editorBox = (page: Page) =>
  page.getByRole("dialog", { name: "Edit prompt", exact: true })
    .getByRole("textbox", { name: "Editor text", exact: true });

export function expectEditor(page: Page, text: string | RegExp) {
  return expectPrompt(editorBox(page), text);
}

/** Read authored whitespace, not the browser's accessible-name normalization. */
export function promptValue(box: Locator): Promise<string> {
  return box.evaluate((element) => {
    return Array.from(element.children, (child) => {
      if (child.hasAttribute("data-prompt-run")) {
        const run = child as HTMLElement;
        return run.textContent?.slice(
          0,
          Number(run.dataset.promptEnd) - Number(run.dataset.promptRun),
        );
      }
      return child.querySelector(".otk-prompt-pill-label")?.firstChild
        ?.textContent ?? "";
    }).join("");
  });
}

export async function expectPrompt(box: Page | Locator, text: string | RegExp) {
  const target = "url" in box ? promptBox(box) : box;
  const assertion = expect.poll(() => promptValue(target));
  if (typeof text === "string") await assertion.toBe(text);
  else await assertion.toMatch(text);
}

export function selectionOffsets(box: Locator) {
  return box.evaluate((element) => {
    const selection = element.ownerDocument.getSelection();
    if (!selection?.rangeCount) return [-1, -1];
    const selected = selection.getRangeAt(0);
    if (
      !element.contains(selected.startContainer) ||
      !element.contains(selected.endContainer)
    ) return [-1, -1];
    return [
      [selected.startContainer, selected.startOffset],
      [selected.endContainer, selected.endOffset],
    ].map(([node, offset]) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.setEnd(node as Node, offset as number);
      return range.toString().replaceAll("\u200b", "").length;
    });
  });
}

/** Serializable callback for geometry probes. Never inserts a measuring node. */
export function caretGeometry(element: Element) {
  const selection = element.ownerDocument.getSelection();
  if (!selection?.focusNode || !element.contains(selection.focusNode)) {
    return [0, 0];
  }
  const range = element.ownerDocument.createRange();
  range.setStart(selection.focusNode, selection.focusOffset);
  range.collapse(true);
  const box = element.getBoundingClientRect();
  const caret = range.getBoundingClientRect();
  return [caret.top - box.top, caret.bottom - box.top];
}
