// SPDX-License-Identifier: LGPL-3.0-only
import {
  compareMessages,
  type ContentSession,
  type Message,
  type MessageCursor,
  type MessagePage,
} from "@otk/protocol";

// Keep only the fields used by the canonical message comparator, never bodies.
type Position = Pick<Message, "id" | "sourceOrder" | "time">;
const compare = compareMessages as (a: Position, b: Position) => number;
const position = ({ id, sourceOrder, time }: Message): Position => ({
  id,
  sourceOrder,
  time: { created: time.created },
});
type Frontier = MessageCursor | null | undefined;

interface PageLink {
  groups: string[][];
  lower: Position | undefined;
}

interface Range {
  key: string;
  gap?: string;
  // In acquisition order. Links at or after `next` are parked, not proof.
  links: Map<MessageCursor | undefined, PageLink>;
  next: Frontier;
  ids: Map<string, Position>;
  // Raw pages, uninterrupted live delivery and clockless preview identities
  // can witness overlap. Replayed bodies cannot.
  overlapIDs: Set<string>;
  observed: Set<string>;
}

/** The newest proven rows and the cursor just below them. */
export interface AcquiredWindow {
  first: string;
  older: Frontier;
}

export interface CoverageGap {
  key: string;
  newer: string;
  older: string;
}

/** Queue rows have no place in history yet: they prove neither coverage nor
 * overlap, and one delivered later can land any distance from its old
 * neighbors. */
const inQueue = (message: Message) =>
  message.role === "user" && !!message.inbox;

const has = (link: PageLink, matches: (id: string) => boolean) =>
  link.groups.some((ids) => ids.some(matches));

function* acquired(range: Range) {
  for (const entry of range.links) {
    if (entry[0] === range.next) return;
    yield entry;
  }
}

function install(
  range: Range,
  before: MessageCursor | undefined,
  older: Frontier,
  messages: readonly Message[],
  groups = [messages.map((m) => m.id)],
) {
  const link = {
    groups,
    lower: messages[0]
      ? position(messages[0])
      : [...acquired(range)].at(-1)?.[1].lower,
  };
  range.links.set(before, link);
  range.next = older;
  for (const message of messages) {
    range.ids.set(message.id, position(message));
    if (!inQueue(message)) range.overlapIDs.add(message.id);
  }
  return link;
}

function newest(messages: readonly Message[]): Range {
  return {
    key: `range:${messages.at(-1)?.id ?? ""}`,
    links: new Map(),
    ids: new Map(),
    overlapIDs: new Set(),
    observed: new Set(),
    next: undefined,
  };
}

function joins(
  range: Range,
  page: readonly Message[],
  older: Frontier,
  same: boolean,
) {
  return page.some(({ id }) => range.overlapIDs.has(id)) ||
    (same && older != null && range.links.has(older));
}

function absorb(
  range: Range,
  prior: Range,
  same: boolean,
  loaded: ReadonlySet<string>,
) {
  for (const [id, value] of prior.ids) {
    if (!range.ids.has(id)) range.ids.set(id, value);
  }
  for (const id of prior.overlapIDs) range.overlapIDs.add(id);
  if (!same) return;
  for (const id of prior.observed) range.observed.add(id);

  const links = [...acquired(prior)];
  const end = links.at(-1)?.[1].lower;
  const last = [...acquired(range)].at(-1)?.[1];
  if (!last || !links.length) return;
  // Keep the deeper frontier. An exhausted fresh page cannot be reopened
  // by overlapping a shorter, previously acquired interval.
  const reuse = range.next !== null && prior.next !== undefined &&
    (prior.next === null || !last.lower ||
      (end && compare(end, last.lower) <= 0)) &&
    (prior.next === null || !range.links.has(prior.next));
  for (const [before, link] of links) {
    const groups = link.groups.flatMap((ids) => {
      const retained = ids.filter((id) => !loaded.has(id));
      return retained.length ? [retained] : [];
    });
    if (reuse && before !== undefined && !range.links.has(before)) {
      range.links.set(before, { groups, lower: link.lower });
    } else {
      last.groups.push(...groups);
    }
  }
  if (reuse) {
    range.next = prior.next;
    // The prior frontier may belong to its root link, folded into ours.
    const frontierLink = [...acquired(range)].at(-1)?.[1];
    if (frontierLink) frontierLink.lower = end ?? frontierLink.lower;
  }
}

function absent(
  held: Iterable<Position>,
  items: readonly Message[],
  older: Frontier,
  upper?: Position,
) {
  const lower = items[0];
  if (older !== null && !lower) return [];
  const present = new Set(items.map((item) => item.id));
  const deleted: string[] = [];
  for (const row of held) {
    if (
      !present.has(row.id) && (!upper || compare(row, upper) < 0) &&
      (older === null || compare(row, lower) >= 0)
    ) deleted.push(row.id);
  }
  return deleted;
}

/** A newest page says so when the server could not read its queue. */
export function listsQueue(session: Pick<ContentSession, "notices">): boolean {
  return !session.notices?.some(({ code }) =>
    code === "queued-messages.unsupported"
  );
}

/** No page boundary covers a queue row, but a newest page lists the whole
 * native queue: a held queue row it omits was delivered or cancelled unseen,
 * however old that row is. */
export function staleInboxMessageIDs(
  held: readonly Message[],
  pageItems: readonly Message[],
): string[] {
  const present = new Set(pageItems.map((item) => item.id));
  return held.flatMap((message) =>
    inQueue(message) && !present.has(message.id) ? [message.id] : []
  );
}

/** Owns coverage, not bodies. A cursor is the first unacquired boundary. */
export function createAcquiredRange() {
  let ranges: Range[] = [];
  const paging = new Map<Range, number>();
  let anchor = new Set<string>();

  const prune = (
    deleted: readonly string[],
    pageIDs: readonly Message[],
    owner: Range,
  ) => {
    const installed = new Set(pageIDs.map((message) => message.id));
    for (const range of ranges) {
      const removed = new Set(deleted.filter((id) => range.ids.delete(id)));
      if (range !== owner) {
        for (const id of installed) {
          if (range.ids.delete(id)) removed.add(id);
        }
      }
      if (!removed.size) continue;
      for (const id of removed) {
        range.overlapIDs.delete(id);
        range.observed.delete(id);
      }
      for (const link of range.links.values()) {
        link.groups = link.groups.map((ids) =>
          ids.filter((id) => !removed.has(id))
        );
      }
    }
    ranges = ranges.filter((range, i) => i === 0 || range.ids.size > 0);
  };

  const bounds = () =>
    ranges.flatMap(({ key, ids, next }) => {
      let oldest: Position | undefined;
      let latest: Position | undefined;
      for (const row of ids.values()) {
        if (!oldest || compare(row, oldest) < 0) oldest = row;
        if (!latest || compare(row, latest) > 0) latest = row;
      }
      return oldest && latest
        ? [{ key, first: oldest.id, last: latest.id, next }]
        : [];
    });

  function gapKey(id: string) {
    const range = ranges.find(({ ids }) => ids.has(id))!;
    if (range.gap) return range.gap;
    const base = `gap:${id}`;
    let key = base;
    for (let suffix = 1; ranges.some(({ gap }) => gap === key); suffix++) {
      key = `${base}:${suffix}`;
    }
    return range.gap = key;
  }

  function replaceHead(
    head: Range,
    items: readonly Message[],
    deleted: readonly string[],
    same: boolean,
    older: Frontier,
  ) {
    const loaded = new Set(head.ids.keys());
    let count = 0;
    for (const range of ranges) {
      if (!joins(range, items, older, same)) break;
      absorb(head, range, same, loaded);
      count++;
    }
    const retained = ranges.slice(count);
    if (!same) {
      for (const range of retained) {
        range.links.clear();
        range.observed.clear();
        if (range.next !== null) range.next = undefined;
      }
    }
    ranges = [head, ...retained];
    prune(deleted, items, head);
    return { joined: count > 0 };
  }

  function extend(
    key: string,
    before: MessageCursor,
    older: MessageCursor | null,
    messages: readonly Message[],
  ) {
    const range = ranges.find((range) => range.key === key);
    if (!range || before !== range.next) {
      throw new Error("Unacquired message boundary");
    }
    return installOlder(range, before, older, messages);
  }

  function installOlder(
    range: Range,
    before: MessageCursor,
    older: MessageCursor | null,
    page: readonly Message[],
    retain?: (id: string) => boolean,
    bodies: readonly Message[] = page,
  ) {
    const index = ranges.indexOf(range);
    const links = [...acquired(range)];
    if (
      older !== null &&
      (older === before || links.some(([key]) => key === older))
    ) {
      throw new Error("Message cursor did not advance");
    }
    // `before` is opaque. Its preceding acquired page witnesses an exclusive
    // upper bound; without that witness, absence does not establish deletion.
    const upper = links.at(-1)?.[1].lower;
    const omitted = upper
      ? absent(
        ranges.slice(index).flatMap((r) =>
          [...r.ids.values()].filter(({ id }) => !retain?.(id))
        ),
        page,
        older,
        upper,
      )
      : [];
    const pageIDs = new Set(page.map(({ id }) => id));
    const loaded = new Set([...pageIDs, ...bodies.map(({ id }) => id)]);
    range.links = new Map(links);
    const link = install(range, before, older, page);
    let count = 0;
    for (const prior of ranges.slice(index + 1)) {
      if (!joins(prior, page, older, true)) break;
      absorb(range, prior, true, loaded);
      count++;
    }
    ranges.splice(index + 1, count);
    // Replay is newer than the page's absence. It can preserve an ID but
    // cannot erase or take ownership from a separate acquired range.
    const deleted = omitted.filter((id) => !loaded.has(id));
    prune(deleted, page, range);
    for (const message of bodies) {
      const owner = ranges.find(({ ids }) => ids.has(message.id)) ?? range;
      owner.ids.set(message.id, position(message));
      if (owner !== range) owner.observed.add(message.id);
      else if (!pageIDs.has(message.id)) link.groups[0].push(message.id);
    }
    return { joined: count > 0, deleted };
  }

  return {
    get next() {
      return ranges.length === 1 ? ranges[0].next : undefined;
    },
    get frontier() {
      return ranges[0]?.next;
    },
    clear() {
      ranges = [];
      paging.clear();
      anchor.clear();
    },
    preview(items: readonly Message[], held: readonly Message[]) {
      const head = newest(items);
      for (const message of items) {
        head.ids.set(message.id, position(message));
        if (!inQueue(message)) head.overlapIDs.add(message.id);
      }
      const older = items.length ? undefined : null;
      const deleted = absent(held, items, older);
      replaceHead(head, items, deleted, false, older);
      return { deleted };
    },
    /** A page always knows its `older` boundary. A saved window may not; its
     * unknown frontier is repaired like one lost to trimming. */
    head(
      page: Pick<MessagePage, "items"> & { older: Frontier },
      held: readonly Message[],
      { same, queue = true }: { same: boolean; queue?: boolean },
    ) {
      const head = newest(page.items);
      install(head, undefined, page.older, page.items);
      // Without a cursor no page link proves these rows; their source does.
      if (page.older === undefined) {
        for (const id of head.ids.keys()) head.observed.add(id);
      }
      const deleted = [
        ...new Set([
          ...absent(held, page.items, page.older),
          ...(queue ? staleInboxMessageIDs(held, page.items) : []),
        ]),
      ];
      const { joined } = replaceHead(
        head,
        page.items,
        deleted,
        same,
        page.older,
      );
      return { joined, deleted };
    },
    extend,
    /** Read against the exact acquired range, not a key a replacement can reuse. */
    leasePage() {
      const range = ranges[0];
      const before = range?.next;
      if (!range || before == null) return;
      paging.set(range, (paging.get(range) ?? 0) + 1);
      let released = false;
      const current = () =>
        !released && ranges.includes(range) &&
        range.next === before;
      return {
        before,
        current,
        extend(
          page: Pick<MessagePage, "older" | "items">,
          evidence?: {
            retain?(id: string): boolean;
            bodies?: readonly Message[];
          },
        ) {
          if (current()) {
            return installOlder(
              range,
              before,
              page.older,
              page.items,
              evidence?.retain,
              evidence?.bodies,
            );
          }
        },
        release() {
          if (released) return;
          released = true;
          const count = paging.get(range) ?? 0;
          if (count > 1) paging.set(range, count - 1);
          else paging.delete(range);
        },
      };
    },
    /** The viewport leases a bounded reading slice, not the path to the tail. */
    leaseAnchor(ids: Iterable<string>) {
      anchor = new Set(ids);
    },
    /** Use the same eviction decision for proof and for its rendered bodies. */
    retainLeases(retained: Set<string>) {
      for (const id of anchor) retained.add(id);
      for (const range of ranges) {
        if (paging.has(range) || (!range.ids.size && range.next != null)) {
          for (const id of range.ids.keys()) retained.add(id);
        }
      }
    },
    /** The cursor is undefined when no acquired page boundary fits the limit. */
    window(limit: number): AcquiredWindow | undefined {
      const head = ranges[0];
      if (!head) return;
      const rows = [...head.ids.values()].sort((a, b) => compare(b, a));
      const proven = new Set(head.observed);
      const links = [...acquired(head)];
      for (const [, link] of links) {
        for (const group of link.groups) for (const id of group) proven.add(id);
      }
      const gap = rows.findIndex(({ id }) => !proven.has(id));
      const size = Math.min(limit, gap < 0 ? rows.length : gap);
      const reach = rows.slice(0, size),
        last = reach.at(-1),
        beyond = rows[size];
      if (!last) return;
      for (let i = links.length - 1; i >= 0; i--) {
        const { lower } = links[i][1];
        // An empty page ends below every row that arrived after it.
        if (beyond && (!lower || compare(beyond, lower) >= 0)) continue;
        const first = lower
          ? reach.findLast((row) => compare(row, lower) >= 0)
          : last;
        if (first) {
          return {
            first: first.id,
            older: i + 1 < links.length ? links[i + 1][0] : head.next,
          };
        }
      }
      return { first: last.id, older: undefined };
    },
    ranges: bounds,
    gaps(): readonly CoverageGap[] {
      const rows = bounds();
      return rows.slice(1).map((older, i) => ({
        key: gapKey(older.last),
        newer: rows[i].first,
        older: older.last,
      }));
    },
    known: (id: string) => ranges.some((range) => range.ids.has(id)),
    observe(message: Message, uninterrupted: boolean) {
      // Only the first accepted live upsert proves a newly acquired body.
      // A header on its own does not revalidate any previously acquired row.
      const head = ranges[0];
      if (head && !ranges.some((range) => range.ids.has(message.id))) {
        head.ids.set(message.id, position(message));
        head.observed.add(message.id);
        if (uninterrupted && !inQueue(message)) {
          head.overlapIDs.add(message.id);
        }
      }
    },
    remove(id: string) {
      if (ranges[0]) prune([id], [], ranges[0]);
    },
    current: (id: string) =>
      ranges.some((range) =>
        range.observed.has(id) ||
        [...acquired(range)].some(([, link]) => has(link, (key) => key === id))
      ),
    visit(visible: ReadonlySet<string>, visited: Set<string>) {
      for (const range of ranges) {
        for (const { groups } of range.links.values()) {
          for (const ids of groups) {
            if (ids.some((id) => visible.has(id))) {
              for (const id of ids) visited.add(id);
            }
          }
        }
      }
    },
    /** Bound residency without parking the older still-renderable window.
     * A deliberate hole retires adjacency; only the prefix of intact page
     * links can advance the head cursor. Kept bodies retain their proof. */
    trim(ordered: readonly string[], removed: ReadonlySet<string>) {
      const next: Range[] = [];
      for (const range of ranges) {
        if (paging.has(range)) {
          next.push(range);
          continue;
        }
        const split: Map<string, Position>[] = [];
        let run: Map<string, Position> | undefined;
        for (const id of ordered) {
          const row = range.ids.get(id);
          if (!row) continue;
          if (removed.has(id) && !anchor.has(id)) {
            run = undefined;
            continue;
          }
          if (!run) split.push(run = new Map());
          run.set(id, row);
        }
        if (!split.length) continue;
        if (
          ![...range.ids.keys()].some((id) =>
            removed.has(id) && !anchor.has(id)
          )
        ) {
          next.push(range);
          continue;
        }
        const proof = new Set(range.observed);
        for (const [, link] of acquired(range)) {
          for (const group of link.groups) {
            for (const id of group) proof.add(id);
          }
        }
        const newestFirst = split.reverse();
        for (const [i, ids] of newestFirst.entries()) {
          const last = [...ids.keys()].at(-1)!;
          const links = new Map<MessageCursor | undefined, PageLink>();
          let frontier: Frontier = undefined;
          if (i === 0) {
            frontier = range.next;
            // Resume at the first discarded or only partly retained page.
            for (const [before, link] of acquired(range)) {
              if (has(link, (id) => !ids.has(id))) {
                frontier = before;
                break;
              }
              links.set(before, link);
            }
          }
          next.push({
            ids,
            overlapIDs: new Set(
              [...ids.keys()].filter((id) => range.overlapIDs.has(id)),
            ),
            key: i === 0 ? range.key : `range:${last}`,
            gap: i === 0 ? range.gap : undefined,
            links,
            next: frontier,
            observed: new Set([...ids.keys()].filter((id) => proof.has(id))),
          });
        }
      }
      ranges = next;
    },
    evict(ordered: readonly string[], removed: ReadonlySet<string>) {
      const park: string[] = [];
      const olderIDs = new Set(
        ranges.slice(1).flatMap((range) => [...range.ids.keys()]),
      );
      for (const [i, range] of ranges.entries()) {
        if (paging.has(range)) continue;
        const belongs = i === 0
          ? (id: string) => !olderIDs.has(id)
          : (id: string) => range.ids.has(id);
        const ids = ordered.filter(belongs);
        const dropping = (id: string) => removed.has(id) && !anchor.has(id);
        const last = ids.findLastIndex(dropping);
        park.push(
          ...ids.slice(0, Math.max(last, 0)).filter((id) =>
            !dropping(id) && !anchor.has(id)
          ),
        );
        const evicted = [...removed].filter((id) =>
          belongs(id) && dropping(id)
        );
        if (!evicted.length) continue;
        for (const id of evicted) range.observed.delete(id);
        const covered = new Set(
          [...range.links.values()].flatMap((link) => link.groups.flat()),
        );
        if (evicted.some((id) => !covered.has(id))) {
          // A live-tail body may not yet be part of any page link.
          range.next = undefined;
          continue;
        }
        for (const [before, link] of acquired(range)) {
          if (has(link, (id) => belongs(id) && dropping(id))) {
            range.next = before;
            break;
          }
        }
      }
      const parked = new Set(park);
      return ordered.filter((id) => parked.has(id));
    },
  };
}
