// SPDX-License-Identifier: LGPL-3.0-only
import type { ContextTarget } from "@otk/client";
import { onCleanup } from "solid-js";

export type ContextPoint = { x: number; y: number };
type ResolveTarget = (point?: ContextPoint) => ContextTarget | undefined;
const targets = new WeakMap<HTMLElement, ResolveTarget>();

/** Translate a completed gesture into the same mouse-context intent at a point. */
export function contextMenuAtPoint(
  origin: Pick<HTMLElement, "dispatchEvent">,
  clientX: number,
  clientY: number,
): void {
  origin.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      composed: true,
      cancelable: true,
      button: 2,
      clientX,
      clientY,
    }),
  );
}

/** Declare a target for an imperative surface for exactly its mounted lifetime. */
export function bindContextTarget(
  element: HTMLElement,
  resolve: ResolveTarget,
): () => void {
  targets.set(element, resolve);
  return function release() {
    if (targets.get(element) === resolve) targets.delete(element);
  };
}

/** Declare identity/data, never event handling. Data is read at invocation. */
export function contextTarget<T>(
  target: () => ContextTarget<T> | undefined,
): (element: HTMLElement) => void {
  const releases = new Map<HTMLElement, () => void>();
  // Capture the rendering owner now: native ref callbacks run at commit time,
  // outside the component's reactive ownership scope.
  onCleanup(() => {
    for (const release of releases.values()) release();
    releases.clear();
  });
  return (element) => {
    releases.set(element, bindContextTarget(element, target));
  };
}

/** The element that owns the menu's target: the nearest one in the composed
 * path that declares a context target, else the first node. A menu anchored
 * here survives re-rendered content inside its owner (a prompt confirmed by
 * native, a streaming reply) and closes only when that owner goes away. */
export function contextMenuOrigin<T>(
  path: readonly T[],
  declares: (node: T) => boolean,
): T | undefined {
  return path.find(declares) ?? path[0];
}

/** Whether this element declares a context target. */
export function declaresContextTarget(node: EventTarget): boolean {
  return node instanceof HTMLElement && targets.has(node);
}

/** Only the app-wide owner resolves the composed ancestor path. */
export function contextTargets(
  path: readonly EventTarget[],
  point?: ContextPoint,
): ContextTarget[] {
  return path.flatMap((node) => {
    const target = node instanceof HTMLElement
      ? targets.get(node)?.(point)
      : undefined;
    return target ? [target] : [];
  });
}
