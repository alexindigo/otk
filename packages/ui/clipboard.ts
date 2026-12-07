// SPDX-License-Identifier: LGPL-3.0-only
import { createPresentationDeadline, RequestFailure } from "@otk/client";
import { randomID } from "@otk/protocol";
import { nativeTextField } from "./keyboard/ownership.ts";

const source = "[data-copy-source]";
const proseBlock = /^(?:P|DIV|H[1-6]|PRE|LI|BLOCKQUOTE|TR)$/;

/** A transient success receipt, independent of pointer state or button paint. */
export function copyConfirmation(publish: (command: string) => void) {
  const expiry = createPresentationDeadline();
  return {
    copied(command: string) {
      publish(command);
      expiry.arm(1500, () => publish(""));
    },
    stop: expiry.cancel,
  };
}

function selectionRectContains(
  range: Range,
  point: { x: number; y: number },
): boolean {
  return [...range.getClientRects()].some((rect) =>
    point.x >= rect.left && point.x <= rect.right &&
    point.y >= rect.top && point.y <= rect.bottom
  );
}

/** Read a native selection only when the context gesture actually hit it. */
export function selectionTextAt(
  selection: Selection | null,
  target: Node | undefined,
  point?: { x: number; y: number },
): string {
  const text = selection?.toString() ?? "";
  if (!text || !selection) return "";
  const here = point
    ? Array.from(
      { length: selection.rangeCount },
      (_, index) => selection.getRangeAt(index),
    )
      .some((range) => selectionRectContains(range, point))
    : !!target && selection.rangeCount !== 0 &&
      selection.containsNode(target, true);
  return here ? sourceSelectionText(selection) ?? text : "";
}

/** Copy projected inline values as source, in both selection copy paths. */
export function sourceSelectionText(selection: Selection): string | undefined {
  const ranges = Array.from(
    { length: selection.rangeCount },
    (_, i) => selection.getRangeAt(i).cloneRange(),
  ).filter((range) => !range.collapsed);
  const containingElement = (node: Node) =>
    node instanceof Element ? node : node.parentElement;
  if (
    !ranges.some((range) => {
      const common = containingElement(range.commonAncestorContainer);
      return common?.closest(source) ||
        [...(common?.querySelectorAll(source) ?? [])]
          .some((node) => range.intersectsNode(node));
    })
  ) return;
  const fragments = ranges.map((range) => {
    const containingSource = (node: Node) =>
      containingElement(node)?.closest(source);
    const start = containingSource(range.startContainer);
    const end = containingSource(range.endContainer);
    if (start) range.setStartBefore(start);
    if (end) range.setEndAfter(end);
    return range.cloneContents();
  });
  const text = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (node instanceof HTMLElement) {
      if (node.dataset.copySource !== undefined) return node.dataset.copySource;
      if (node.tagName === "BR") return "\n";
      if (node.hidden || node.getAttribute("aria-hidden") === "true") return "";
    }
    const children = Array.from(node.childNodes, text).join("");
    return children && node instanceof Element && proseBlock.test(node.tagName)
      ? `${children}\n`
      : children;
  };
  return fragments.map(text).join("\n").replace(/\n$/, "");
}

export function bindSourceSelectionCopy(): () => void {
  const copy = (event: ClipboardEvent) => {
    const selection = document.getSelection();
    if (
      event.defaultPrevented || !event.clipboardData || !selection ||
      nativeTextField(event.target)
    ) return;
    const text = sourceSelectionText(selection);
    if (text === undefined) return;
    writeClipboardData(event.clipboardData, text);
    event.preventDefault();
  };
  document.addEventListener("copy", copy);
  return () => document.removeEventListener("copy", copy);
}

/** Native Copy/Cut already owns permission and the browser's clipboard event. */
export function writeClipboardData(
  data: Pick<DataTransfer, "setData"> | null | undefined,
  value: string,
): boolean {
  if (!data) return false;
  data.setData("text/plain", value);
  return true;
}

/** Optional shortcut read. Native paste remains available when unavailable or
 * refused, including on plain HTTP where no programmatic read API exists. */
export async function readText(): Promise<string | undefined> {
  if (!globalThis.isSecureContext || !navigator.clipboard?.readText) return;
  try {
    return await navigator.clipboard.readText();
  } catch {
    return undefined;
  }
}

/** One browser write boundary. Rejections are structured FP1 failures so every
 * existing action surface can display action, target, reason and next step. */
export function copyText(
  value: string,
  context?: { actionLabel: string; target: string; recovery: string },
): Promise<void> {
  const secure = globalThis.isSecureContext;
  const clipboard = navigator.clipboard;
  const focused = document.hasFocus();
  const fallback = (cause?: unknown) => {
    try {
      if (copyWithTextarea(value)) return Promise.resolve();
    } catch (error) {
      cause ??= error;
    }
    const failure = new RequestFailure({
      code: "clipboard.unavailable",
      retry: "new-intent",
      diagnosticID: randomID(),
      facts: {
        actionLabel: context?.actionLabel ?? "Copy",
        target: { label: context?.target ?? "Selected source" },
        reason: clipboardFailureReason({ secure, focused, cause }),
        recovery: context?.recovery ??
          "Select the source text and press Ctrl+C (Cmd+C on macOS).",
      },
    });
    failure.cause = cause;
    return Promise.reject(failure);
  };
  try {
    if (secure && clipboard?.writeText) {
      return clipboard.writeText(value).catch(fallback);
    }
  } catch (cause) {
    return fallback(cause);
  }
  return fallback();
}

export function clipboardFailureReason({ secure, focused, cause }: {
  secure: boolean;
  focused: boolean;
  cause?: unknown;
}): string {
  const message = cause instanceof Error ? cause.message : "";
  if (!focused || /document is not focused/i.test(message)) {
    return "The browser page wasn't focused when Copy ran.";
  }
  if (!secure) {
    return "Clipboard access requires HTTPS, and the browser refused the fallback copy.";
  }
  if (message) return `${message} The fallback copy also failed.`;
  return "The browser did not accept the fallback clipboard copy.";
}

function copyWithTextarea(value: string): boolean {
  const focused = document.activeElement;
  const selection = document.getSelection();
  const direction = selection?.rangeCount === 1 && selection.anchorNode &&
      selection.focusNode
    ? {
      anchor: selection.anchorNode,
      anchorOffset: selection.anchorOffset,
      focus: selection.focusNode,
      focusOffset: selection.focusOffset,
    }
    : undefined;
  const ranges = selection
    ? Array.from(
      { length: selection.rangeCount },
      (_, i) => selection.getRangeAt(i).cloneRange(),
    )
    : [];
  const field = document.createElement("textarea");
  field.value = value;
  field.readOnly = true;
  field.setAttribute("aria-label", "Copy source");
  // Native modal focus containment requires the temporary field in that modal.
  const host = focused?.closest("dialog[open]") ?? document.body;
  field.style.cssText = "position:fixed;inset:0;opacity:0;pointer-events:none";
  let copied = false;
  const write = (event: ClipboardEvent) => {
    // Textarea values normalize CR/CRLF. The source, not that value, is copied.
    if (!writeClipboardData(event.clipboardData, value)) return;
    event.preventDefault();
    copied = true;
  };
  field.addEventListener("copy", write);
  try {
    host.append(field);
    field.select();
    return document.execCommand("copy") && copied;
  } finally {
    field.removeEventListener("copy", write);
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    if (selection) {
      selection.removeAllRanges();
      if (direction) {
        selection.setBaseAndExtent(
          direction.anchor,
          direction.anchorOffset,
          direction.focus,
          direction.focusOffset,
        );
      } else {
        for (const range of ranges) selection.addRange(range);
      }
    }
  }
}
