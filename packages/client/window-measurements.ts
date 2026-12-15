// SPDX-License-Identifier: LGPL-3.0-only

/** The store maps measurement revisions to extents. This index associates each
 * retained row with its last committed revision, including across remounts. */
const owners = new WeakMap<Map<string, number>, Map<string, string>>();

export function createWindowMeasurements(
  block: Map<string, number>,
  inline: Map<string, number>,
  revision: (key: string) => string,
) {
  let committed = owners.get(block);
  if (!committed) owners.set(block, committed = new Map());
  const index = committed;
  let width = 0;
  function refreshInline() {
    width = 0;
    for (const token of index.values()) {
      width = Math.max(width, inline.get(token) ?? 0);
    }
  }
  function retire(token: string) {
    block.delete(token);
    inline.delete(token);
  }
  return {
    update(keys: readonly string[]) {
      const retained = new Set(keys);
      for (const [key, token] of index) {
        if (retained.has(key)) continue;
        retire(token);
        index.delete(key);
      }
      for (const key of keys) {
        if (index.has(key)) continue;
        const token = revision(key);
        if (block.has(token)) index.set(key, token);
      }
      refreshInline();
    },
    block(key: string) {
      const token = index.get(key);
      return token === undefined ? undefined : block.get(token);
    },
    measured(key: string) {
      return block.has(revision(key));
    },
    measure(key: string, size: number, nextWidth?: number) {
      const token = revision(key), old = index.get(key);
      const priorWidth = old === undefined ? undefined : inline.get(old);
      const priorHeight = old === undefined ? undefined : block.get(old);
      if (old !== undefined && old !== token) retire(old);
      index.set(key, token);
      block.set(token, size);
      const extent = nextWidth ?? priorWidth;
      if (extent !== undefined) inline.set(token, extent);
      if (extent !== undefined && extent >= width) width = extent;
      else if (priorWidth === width) refreshInline();
      return old !== token || size !== priorHeight || extent !== priorWidth;
    },
    invalidate(key: string) {
      const token = index.get(key);
      if (token === undefined || !block.has(token)) return false;
      retire(token);
      index.delete(key);
      refreshInline();
      return true;
    },
    inlineSize() {
      return width;
    },
    clearInline() {
      inline.clear();
      width = 0;
    },
  };
}
