// SPDX-License-Identifier: LGPL-3.0-only
import { sourceViewport } from "./viewport.ts";
/** Image visibility borrows the shared viewport's native observation boundary. */
export function imageVisibility() {
  const entries = new Map<
    string,
    { node: HTMLElement; visible(): void; rank(): number; release?(): void }
  >();
  let owner: ReturnType<typeof sourceViewport> | undefined;
  const ordered = () =>
    [...entries].sort((a, b) => a[1].rank() - b[1].rank()).map(([id]) => id);
  return {
    connect(root: HTMLElement) {
      owner = sourceViewport(root, ordered, (range) => {
        if (!range) return;
        const ids = ordered(),
          first = ids.indexOf(range.first),
          last = ids.indexOf(range.last);
        for (const id of ids.slice(first, last + 1)) {
          const entry = entries.get(id);
          entries.delete(id);
          entry?.visible();
          entry?.release?.();
        }
      });
      for (const [id, entry] of entries) {
        entry.release = owner.attach(entry.node, id);
      }
    },
    observe(
      node: HTMLElement,
      id: string,
      rank: () => number,
      visible: () => void,
    ) {
      const entry = { node, visible, rank, release: owner?.attach(node, id) };
      entries.set(id, entry);
      return () => {
        entries.delete(id);
        entry.release?.();
      };
    },
    dispose() {
      owner?.dispose();
      entries.clear();
      owner = undefined;
    },
  };
}
