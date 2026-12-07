// SPDX-License-Identifier: LGPL-3.0-only
import { afterFocusLayout, canFocus } from "../../keyboard/focus.ts";
import { becameEditorReady } from "./composer-rules.ts";

export function composerIsShown(facts: {
  laidOut: boolean;
  inViewport: boolean;
  pageVisible: boolean;
  modal: boolean;
}): boolean {
  return facts.laidOut && facts.inViewport && facts.pageVisible && !facts.modal;
}

export function composerVisibility(facts: {
  laidOut: boolean;
  inViewport: boolean;
  pageVisible: boolean;
  dialog?: "origin" | "occluding";
  popover: boolean;
}) {
  // A preview blocks interaction while open, but its dismissal returns the
  // reader to its source, rather than revealing an unchanged editor anew.
  return {
    shown: composerIsShown({ ...facts, modal: facts.dialog === "occluding" }),
    attention: facts.dialog === "origin" || facts.popover,
  };
}

export function composerReveal(
  previous: boolean,
  shown: boolean,
  attention: boolean,
) {
  // A picker or preview doesn't hide the editor. Keep its focus return, unless
  // the editor was actually revealed while the picker still held attention.
  const visible = shown && (previous || !attention);
  return { visible, focus: becameEditorReady(visible, previous) };
}

/** Invalidate from the editor's layout and browser surfaces, never from routes. */
export function observeComposerVisibility(
  editor: HTMLElement,
  change: (shown: boolean, attention: boolean) => void,
): { sample(): void; disconnect(): void } {
  const doc = editor.ownerDocument;
  let inViewport = false, connected = true;
  function sample() {
    if (!connected) return;
    const dialog = doc.querySelector("dialog[open]");
    const { shown, attention } = composerVisibility({
      laidOut: canFocus(editor),
      inViewport,
      pageVisible: doc.visibilityState === "visible",
      dialog: !dialog
        ? undefined
        : dialog.getAttribute("data-focus-return") === "origin"
        ? "origin"
        : "occluding",
      popover: !!doc.querySelector(":popover-open:not(.otk-popover-tooltip)"),
    });
    change(shown, attention);
  }
  const viewport = new IntersectionObserver(([entry]) => {
    inViewport = entry.isIntersecting && entry.intersectionRatio > 0;
    sample();
  });
  viewport.observe(editor);
  // Native modal open/close and inert ancestors (including narrow sheets) do
  // not change viewport intersection. Watch the browser's sources of truth.
  const surfaces = new MutationObserver(sample);
  surfaces.observe(doc, {
    subtree: true,
    attributes: true,
    attributeFilter: ["open", "data-focus-return"],
  });
  const layout = new MutationObserver(sample);
  for (let node: HTMLElement | null = editor; node; node = node.parentElement) {
    layout.observe(node, {
      attributeFilter: ["hidden", "inert", "class", "style"],
    });
  }
  function visibilityChanged() {
    if (doc.visibilityState !== "visible") sample();
  }
  function popoverChanged() {
    // A visible request held by an attention-owning popover can be retried
    // after its native dismissal without treating every picker as occlusion.
    afterFocusLayout(sample);
  }
  doc.addEventListener("visibilitychange", visibilityChanged);
  doc.addEventListener("beforetoggle", popoverChanged, true);
  return {
    sample,
    disconnect() {
      connected = false;
      viewport.disconnect();
      surfaces.disconnect();
      layout.disconnect();
      doc.removeEventListener("visibilitychange", visibilityChanged);
      doc.removeEventListener("beforetoggle", popoverChanged, true);
    },
  };
}
