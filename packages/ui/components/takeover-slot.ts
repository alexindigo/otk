// SPDX-License-Identifier: LGPL-3.0-only

/** A slot borrows the first card's measured extent across automatic handoffs. */
export function createTakeoverSlot() {
  let first: string | undefined, block: number | undefined;
  return {
    extent(key: string | undefined): number | undefined {
      if (!key) {
        first = undefined;
        block = undefined;
      } else if (!first) first = key;
      return block;
    },
    measured(key: string, extent: number): boolean {
      if (
        block === undefined && first === key && Number.isFinite(extent) &&
        extent > 0
      ) {
        block = extent;
        return true;
      }
      return false;
    },
  };
}

/** The layout owner reads only its own outer box. Replacing its body cannot
 * change the reservation; normal explicitly opened layouts remain intrinsic. */
export function measureTakeoverSlot(
  slot: ReturnType<typeof createTakeoverSlot>,
  key: string,
  element: HTMLElement,
  publish: () => void,
): () => void {
  const read = () => {
    if (
      element.isConnected &&
      slot.measured(key, element.getBoundingClientRect().height)
    ) publish();
  };
  read();
  const resize = new ResizeObserver(read);
  resize.observe(element);
  return () => resize.disconnect();
}
