// SPDX-License-Identifier: LGPL-3.0-only

/** Observe the visible card even where its paint lets clicks pass through. */
export function bindToastHold(
  card: HTMLElement,
  change: (held: boolean) => void,
) {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const root = card.ownerDocument;
  let pointer: { x: number; y: number } | undefined;
  let held = false;
  const set = (next: boolean) => {
    if (held === next) return;
    held = next;
    change(held);
  };
  const focused = () => card.contains(root.activeElement);
  const hovered = () => {
    if (!pointer || !card.isConnected || card.inert) return false;
    const { left, right, top, bottom } = card.getBoundingClientRect();
    return pointer.x >= left && pointer.x < right &&
      pointer.y >= top && pointer.y < bottom;
  };
  const move = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    pointer = { x: event.clientX, y: event.clientY };
    set(focused() || hovered());
  };
  const capture = { ...options, capture: true, passive: true };
  root.addEventListener("pointermove", move, capture);
  root.addEventListener("pointerover", move, capture);
  root.addEventListener("pointerout", (event) => {
    if (event.relatedTarget || event.pointerType === "touch") return;
    pointer = undefined;
    set(focused());
  }, capture);
  card.addEventListener("focusin", () => set(true), options);
  card.addEventListener("focusout", (event) => {
    const target = event.relatedTarget;
    set(hovered() || target instanceof Node && card.contains(target));
  }, options);
  root.defaultView?.addEventListener(
    "resize",
    () => set(card.isConnected && (hovered() || focused())),
    options,
  );
  return () => {
    controller.abort();
    set(false);
  };
}
