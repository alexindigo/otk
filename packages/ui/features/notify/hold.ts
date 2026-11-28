// SPDX-License-Identifier: LGPL-3.0-only

/** A rejected mouse-leave is possible when a portal is moved. Observe the
 * next browser target as well as local edges; interaction belongs to the
 * mounted card, not to a delivery ID that survives the portal move. */
export function bindToastHold(
  card: HTMLElement,
  change: (held: boolean) => void,
) {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const root = card.ownerDocument;
  let held = false;
  const set = (next: boolean) => {
    if (held === next) return;
    held = next;
    change(held);
  };
  const focused = () => card.contains(root.activeElement);
  const hovered = () => card.matches(":hover");
  card.addEventListener("mouseenter", () => set(true), options);
  card.addEventListener("mouseleave", () => set(focused()), options);
  root.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const target = event.target;
    set(
      card.isConnected &&
        (focused() || target instanceof Node && card.contains(target)),
    );
  }, { ...options, capture: true });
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
