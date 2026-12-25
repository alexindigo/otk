// SPDX-License-Identifier: LGPL-3.0-only

/** One page of turn IDs, newest first. */
export type TurnPage = { ids: readonly string[]; next?: string };

/** The position of every turn in a thread, as Codex lists them.
 *
 * Pages arrive newest first and carry no positions, and clocks and IDs do not
 * prove an order, so positions are counted once and then extended. */
export class TurnOrder {
  #ids: string[] = [];
  #positions = new Map<string, number>();
  #refreshing: Promise<void> = Promise.resolve();

  position(id: string): number | undefined {
    return this.#positions.get(id);
  }

  /** A turn that Codex just started is the newest one. */
  append(id: string): number {
    const known = this.#positions.get(id);
    if (known !== undefined) return known;
    this.#positions.set(id, this.#ids.length);
    return this.#ids.push(id) - 1;
  }

  /** Read back to the newest turn still known; later known ones are gone. */
  refresh(read: (cursor?: string) => Promise<TurnPage>): Promise<void> {
    const work = this.#refreshing.then(() => this.#scan(read));
    this.#refreshing = work.catch(() => {});
    return work;
  }

  async #scan(read: (cursor?: string) => Promise<TurnPage>): Promise<void> {
    const counted = this.#ids.length;
    const found: string[] = [], seen = new Set<string>();
    let cursor: string | undefined, joint = -1;
    const cursors = new Set<string>();
    scan: do {
      const page = await read(cursor);
      for (const id of page.ids) {
        const known = this.#positions.get(id);
        if (known !== undefined) {
          joint = known;
          break scan;
        }
        if (!seen.has(id)) found.push(id);
        seen.add(id);
      }
      cursor = page.next;
      if (cursor !== undefined) {
        if (cursors.has(cursor)) throw new Error("Turn list did not advance");
        cursors.add(cursor);
      }
    } while (cursor !== undefined);
    // Codex can start a turn after its page was read.
    const late = this.#ids.slice(counted).filter((id) => !seen.has(id));
    this.#ids = [...this.#ids.slice(0, joint + 1), ...found.reverse()]
      .filter((id) => !late.includes(id)).concat(late);
    this.#positions = new Map(this.#ids.map((id, index) => [id, index]));
  }
}
