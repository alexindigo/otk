// SPDX-License-Identifier: LGPL-3.0-only
import type { HelpFacts } from "../tooltip.ts";
import type { TooltipPoint } from "./help-placement.ts";

export type TooltipHelp = { text: string } | HelpFacts;
export const TOOLTIP_HELP_ATTRIBUTES = [
  "data-otk-tooltip",
  "aria-description",
  "data-otk-help-name",
  "data-otk-help-details",
  "data-otk-help-source",
];

export function isPassiveTooltipElement(element: HTMLElement): boolean {
  return element.dataset.otkTooltip === "action" ||
    element.dataset.otkTooltip === "facts";
}

export function resolveTooltipTarget(
  target: EventTarget | null,
  canShow: (element: HTMLElement) => boolean,
): HTMLElement | undefined {
  if (!target || !("nodeType" in target)) return;
  const node = target as Node;
  let element = node.nodeType === 1 ? node as HTMLElement : node.parentElement;
  while (element) {
    const control = element.closest<HTMLElement>("[data-otk-tooltip]");
    if (!control) return;
    if (isPassiveTooltipElement(control) && canShow(control)) return control;
    element = control.parentElement;
  }
}

export function readTooltipHelp(control: HTMLElement): TooltipHelp | undefined {
  if (control.dataset.otkTooltip === "facts") {
    const { otkHelpName, otkHelpDetails, otkHelpSource } = control.dataset;
    if (otkHelpName) {
      return {
        name: otkHelpName,
        details: otkHelpDetails ?? "",
        source: otkHelpSource ?? "",
      };
    }
  } else if (control.dataset.otkTooltip === "action") {
    const text = control.getAttribute("aria-description");
    if (text) return { text };
  }
}

export function sameTooltipHelp(
  a: TooltipHelp | undefined,
  b: TooltipHelp | undefined,
): boolean {
  if (!a || !b) return a === b;
  if ("text" in a) return "text" in b && a.text === b.text;
  return "name" in b && a.name === b.name && a.details === b.details &&
    a.source === b.source;
}

export function isRelevantScrollTarget(
  target: EventTarget | null,
  anchor: HTMLElement | undefined,
): boolean {
  if (!anchor || !target) return false;
  return target === anchor.ownerDocument ||
    target === anchor.ownerDocument.defaultView ||
    ("nodeType" in target && (target as Node).contains(anchor));
}

export function shouldAcceptFocusTooltip(
  target: HTMLElement | undefined,
): boolean {
  return !!target?.matches(":focus-visible");
}

type Reason = "pointer" | "keyboard";

export function movedBeyondDwellJitter(
  origin: TooltipPoint | undefined,
  next: TooltipPoint,
  thresholdPx = 2,
): boolean {
  return !origin ||
    Math.hypot(next.x - origin.x, next.y - origin.y) > thresholdPx;
}

/** Delegated arbitration, with scheduling/DOM observation injected at the edge. */
export function createTooltipSession(options: {
  canShow(element: HTMLElement): boolean;
  intent: {
    rest(element: HTMLElement): void;
    cancel(): void;
    leave(event: "pointerleave" | "focusout"): void;
  };
  hitTest(point: TooltipPoint): EventTarget | null;
  watch(element: HTMLElement, changed: () => void): () => void;
  onOpen(
    element: HTMLElement,
    help: TooltipHelp,
    reason: Reason,
    point?: TooltipPoint,
  ): void;
  onUpdate(
    element: HTMLElement,
    help: TooltipHelp,
    reason: Reason,
    point?: TooltipPoint,
  ): void;
  onClose(): void;
}) {
  let pointerTarget: HTMLElement | undefined;
  let pointerPos: TooltipPoint | undefined;
  let dwellOrigin: TooltipPoint | undefined;
  let focusTarget: HTMLElement | undefined;
  let activeTarget: HTMLElement | undefined;
  let activeHelp: TooltipHelp | undefined;
  let openedBy: Reason | undefined;
  let visible = false;
  let stopWatching: (() => void) | undefined;
  let disposed = false;

  function cancelOpen() {
    dwellOrigin = undefined;
    options.intent.cancel();
  }
  function closed() {
    cancelOpen();
    stopWatching?.();
    stopWatching = undefined;
    visible = false;
    activeTarget = undefined;
    activeHelp = undefined;
    openedBy = undefined;
  }
  function hide() {
    const notify = visible;
    closed();
    if (notify) options.onClose();
  }
  function dismiss() {
    pointerTarget = undefined;
    pointerPos = undefined;
    focusTarget = undefined;
    hide();
  }
  function resolve(target: EventTarget | null) {
    return resolveTooltipTarget(
      target,
      (element) => options.canShow(element) && !!readTooltipHelp(element),
    );
  }
  function present(
    target: HTMLElement | undefined,
    reason: Reason,
    force = false,
  ) {
    const help = target && options.canShow(target) && readTooltipHelp(target);
    if (disposed || !target || !help) {
      hide();
      return;
    }
    cancelOpen();
    const transfer = target !== activeTarget;
    const changed = !sameTooltipHelp(help, activeHelp);
    const modeChanged = reason !== openedBy;
    const wasVisible = visible;
    activeTarget = target;
    activeHelp = help;
    openedBy = reason;
    visible = true;
    if (transfer) {
      stopWatching?.();
      stopWatching = options.watch(target, refresh);
    }
    const point = reason === "pointer" ? pointerPos : undefined;
    if (!wasVisible) options.onOpen(target, help, reason, point);
    else if (transfer || changed || modeChanged || force) {
      options.onUpdate(target, help, reason, point);
    }
  }
  function refresh() {
    if (!visible || !activeTarget) return;
    if (readTooltipHelp(activeTarget)) present(activeTarget, openedBy!);
    else if (openedBy === "pointer" && pointerPos) {
      pointerTarget = resolve(options.hitTest(pointerPos));
      present(pointerTarget, "pointer");
    } else hide();
  }
  function rest(target: HTMLElement) {
    cancelOpen();
    dwellOrigin = pointerPos;
    options.intent.rest(target);
  }
  function rested() {
    if (!disposed && pointerTarget?.isConnected) {
      present(pointerTarget, "pointer");
    }
  }
  function pointer(
    target: EventTarget | null,
    point: TooltipPoint,
    moving = false,
  ) {
    if (disposed) return;
    pointerPos = point;
    const next = resolve(target);
    const changed = next !== pointerTarget;
    pointerTarget = next;
    if (visible) {
      if (next) present(next, "pointer");
      else options.intent.leave("pointerleave");
    } else if (!next) cancelOpen();
    else if (changed || moving && movedBeyondDwellJitter(dwellOrigin, point)) {
      rest(next);
    }
  }
  function pointerOut(relatedTarget: EventTarget | null) {
    if (relatedTarget) return;
    pointerTarget = undefined;
    pointerPos = undefined;
    cancelOpen();
    if (openedBy === "pointer") options.intent.leave("pointerleave");
  }
  function focus(target: EventTarget | null) {
    if (disposed) return;
    const next = resolve(target);
    if (!shouldAcceptFocusTooltip(next)) return;
    focusTarget = next;
    present(next, "keyboard");
  }
  function blur(target: EventTarget | null) {
    if (resolve(target) !== focusTarget) return;
    focusTarget = undefined;
    if (openedBy === "keyboard") options.intent.leave("focusout");
  }
  function scroll(target: EventTarget | null) {
    if (!isRelevantScrollTarget(target, activeTarget ?? pointerTarget)) return;
    if (pointerPos && (openedBy === "pointer" || !visible)) {
      const previous = pointerTarget;
      pointerTarget = resolve(options.hitTest(pointerPos));
      if (visible) present(pointerTarget, "pointer", true);
      else if (!pointerTarget) cancelOpen();
      else if (pointerTarget !== previous) rest(pointerTarget);
    } else hide();
  }
  function dispose() {
    disposed = true;
    dismiss();
  }
  return {
    pointer,
    pointerOut,
    focus,
    blur,
    scroll,
    dismiss,
    closed,
    dispose,
    rested,
  };
}
