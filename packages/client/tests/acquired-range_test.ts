// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import type { Message, MessagePage } from "@otk/protocol";
import {
  createAcquiredRange,
  staleInboxMessageIDs,
} from "../acquired-range.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";

const messages = (...positions: number[]): Message[] =>
  positions.map((n) => ({
    id: `m${n}`,
    sessionID: "session",
    role: "user",
    time: { created: n },
    parts: [],
  }));
const page = (
  older: string | null,
  ...positions: number[]
) => ({ items: messages(...positions), older } satisfies Partial<MessagePage>);
const same = { same: true };
const changed = { same: false };

// Every read places the queue after the history it was read with.
const queued = (n: number, created = n): Message => ({
  ...messages(n)[0],
  role: "user",
  time: { created },
  inbox: { delivery: "queue" },
});

Deno.test("2.389: staleInboxMessageIDs returns only held inbox messages omitted from the newest page", () => {
  const yesterdayQueued = queued(1, 1_000);
  const stillQueued = queued(2, 2_000);
  const held = [...messages(0), yesterdayQueued, stillQueued];
  const newerPage = [...messages(10, 11, 12, 13, 14, 15, 16, 17, 18, 19)];
  assertEquals(staleInboxMessageIDs(held, newerPage), ["m1", "m2"]);
  assertEquals(
    staleInboxMessageIDs(held, [...newerPage, stillQueued]),
    ["m1"],
  );
  // A promoted prompt that still appears in the newest page is not stale.
  const promoted = { ...messages(1)[0], time: { created: 1_500 } };
  assertEquals(
    staleInboxMessageIDs(held, [promoted, ...newerPage, stillQueued]),
    [],
  );
});

Deno.test("a disjoint head retires every queue row it no longer lists", () => {
  const coverage = createAcquiredRange();
  const held = [...messages(1, 2), queued(3), queued(4)];
  coverage.head({ items: held, older: null }, [], changed);
  // Both prompts are older than this page, so its rows alone prove nothing
  // about them. Its queue does: m3 left it, m4 still waits.
  const next = {
    items: [...page("b20", 20, 21).items, queued(4, 22)],
    older: "b20",
  };
  assertEquals(coverage.head(next, held, changed).deleted, ["m3"]);
  assertEquals(coverage.known("m3"), false);
  assertEquals(coverage.known("m4"), true);
  // Committed history outside the page stays held behind the gap.
  assertEquals(coverage.known("m1"), true);
  assertEquals(coverage.gaps().map(({ older }) => older), ["m2"]);
});

Deno.test("a queue row never joins histories it was not part of", () => {
  for (const source of ["head", "preview", "live"] as const) {
    for (const delivered of [false, true]) {
      const coverage = createAcquiredRange();
      const held = [...messages(1, 2), queued(3)];
      if (source === "head") {
        coverage.head({ items: held, older: null }, [], changed);
      } else if (source === "preview") coverage.preview(held, []);
      else {
        coverage.head({ items: messages(1, 2), older: null }, [], changed);
        coverage.observe(held[2], true);
      }
      // The same prompt is on both sides, waiting or since delivered, but
      // the rows between m2 and m20 were never read.
      const prompt = delivered
        ? { ...messages(3)[0], time: { created: 21 } }
        : queued(3, 21);
      const next = { items: [...messages(20), prompt], older: "b20" };
      assertEquals(coverage.head(next, held, changed), {
        joined: false,
        deleted: [],
      });
      assertEquals(coverage.gaps().map(({ newer, older }) => [older, newer]), [
        ["m2", "m20"],
      ]);
    }
  }
});

Deno.test("a preview does not retire queue rows it cannot vouch for", () => {
  const coverage = createAcquiredRange();
  const held = [...messages(1), queued(2)];
  coverage.head({ items: held, older: null }, [], changed);
  assertEquals(coverage.preview(messages(20, 21), held).deleted, []);
});

Deno.test("a gap keeps its key after pruning the row that named it", () => {
  const coverage = createAcquiredRange();
  coverage.preview(messages(1, 2), []);
  coverage.head(page("b9", 9, 10), messages(1, 2), changed);
  assertEquals(coverage.gaps(), [{ key: "gap:m2", newer: "m9", older: "m2" }]);
  coverage.remove("m2");
  assertEquals(coverage.gaps(), [{ key: "gap:m2", newer: "m9", older: "m1" }]);
});

Deno.test("joining an older range retires its gap key", () => {
  const coverage = createAcquiredRange();
  coverage.preview(messages(1, 2), []);
  coverage.head(page("b9", 9, 10), messages(1, 2), changed);
  assertEquals(coverage.gaps()[0].key, "gap:m2");
  coverage.extend("range:m10", "b9", "b2", messages(2, 3));
  assertEquals(coverage.gaps(), []);
  coverage.head(page("b20", 20), messages(1, 2, 3, 9, 10), same);
  assertEquals(coverage.gaps(), [{
    key: "gap:m10",
    newer: "m20",
    older: "m10",
  }]);
});

Deno.test("a reused message ID cannot collide with a live range's gap key", () => {
  const coverage = createAcquiredRange();
  coverage.preview(messages(1, 2), []);
  coverage.head(page("b9", 9, 10), messages(1, 2), changed);
  assertEquals(coverage.gaps()[0].key, "gap:m2");
  coverage.remove("m2");
  const reused = { ...messages(2)[0], time: { created: 12 } };
  coverage.head({ items: [reused], older: "b12" }, messages(1, 9, 10), changed);
  coverage.head(page("b20", 20), [...messages(1, 9, 10), reused], changed);
  assertEquals(coverage.gaps().map(({ key }) => key), [
    "gap:m2:1",
    "gap:m10",
    "gap:m2",
  ]);
});

Deno.test("trim keeps the gap key on the piece that keeps the range key", () => {
  const coverage = createAcquiredRange();
  coverage.preview(messages(1, 2, 3, 4, 5), []);
  coverage.head(page("b9", 9, 10), messages(1, 2, 3, 4, 5), changed);
  assertEquals(coverage.gaps()[0].key, "gap:m5");
  coverage.trim(
    messages(1, 2, 3, 4, 5, 9, 10).map(({ id }) => id),
    new Set(["m2", "m5"]),
  );
  assertEquals(coverage.ranges().map(({ key }) => key), [
    "range:m10",
    "range:m5",
    "range:m1",
  ]);
  assertEquals(coverage.gaps(), [
    { key: "gap:m5", newer: "m9", older: "m4" },
    { key: "gap:m1", newer: "m3", older: "m1" },
  ]);
});

Deno.test("a cached preview joins an overlapping head, removing only covered absences", () => {
  const coverage = createAcquiredRange();
  const held = messages(1, 2, 3, 4);
  const projection = createTranscriptProjection();
  projection.reset(held);
  assertEquals(coverage.preview(held, []), { deleted: [] });
  assertEquals(coverage.current("m2"), false);
  assertEquals(coverage.frontier, undefined);
  assertEquals(coverage.leasePage(), undefined);

  const fresh = page("b2", 2, 4, 5);
  const updated = {
    ...fresh.items[1],
    parts: [{
      id: "updated",
      kind: "text" as const,
      synthetic: false,
      blocks: [],
    }],
  };
  fresh.items[1] = updated;
  assertEquals(coverage.head(fresh, held, changed), {
    joined: true,
    deleted: ["m3"],
  });
  projection.reconcile(fresh.items);
  projection.apply({ op: "message.remove", messageID: "m3" });
  assertEquals(projection.state.messageIDs, ["m1", "m2", "m4", "m5"]);
  assertStrictEquals(projection.state.messagesByID["m2"], held[1]);
  assertEquals(projection.state.messagesByID["m4"], updated);
  assertEquals(coverage.known("m1"), true);
  assertEquals(coverage.current("m1"), false);
  assertEquals(coverage.known("m3"), false);
  assertEquals(coverage.current("m2"), true);
  assertEquals(coverage.gaps(), []);
});

Deno.test("an exhausted head removes every absent cached row", () => {
  const coverage = createAcquiredRange();
  const held = messages(1, 2, 3, 4);
  coverage.preview(held, []);
  assertEquals(coverage.head(page(null, 4), held, changed), {
    joined: true,
    deleted: ["m1", "m2", "m3"],
  });
  assertEquals(coverage.ranges(), [
    { key: "range:m4", first: "m4", last: "m4", next: null },
  ]);
  assertEquals(coverage.next, null);
});

Deno.test("a disjoint head preserves cached identities behind a gap until overlap", () => {
  const coverage = createAcquiredRange();
  const held = messages(1, 2, 3, 4);
  coverage.preview(held, []);
  assertEquals(coverage.head(page("b90", 90, 91), held, changed), {
    joined: false,
    deleted: [],
  });
  assertEquals(coverage.gaps(), [{ key: "gap:m4", newer: "m90", older: "m4" }]);
  assertEquals(coverage.known("m1"), true);
  assertEquals(coverage.current("m1"), false);
  assertEquals(coverage.extend("range:m91", "b90", "b4", messages(4, 5)), {
    joined: true,
    deleted: [],
  });
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.current("m4"), true);
  assertEquals(coverage.current("m1"), false);
  assertEquals(coverage.next, "b4");
});

Deno.test("clockless previews join overlapping ranges without certifying them and prune their span", () => {
  const coverage = createAcquiredRange();
  coverage.preview(messages(1, 2, 3, 4), []);
  assertEquals(coverage.preview(messages(3, 5), messages(1, 2, 3, 4)), {
    deleted: ["m4"],
  });
  assertEquals(coverage.ranges(), [
    { key: "range:m5", first: "m1", last: "m5", next: undefined },
  ]);
  coverage.preview(messages(9, 10), messages(1, 2, 3, 5));
  assertEquals(coverage.gaps(), [{ key: "gap:m5", newer: "m9", older: "m5" }]);
  for (const id of ["m1", "m3", "m5", "m9"]) {
    assertEquals(coverage.current(id), false);
  }
  assertEquals(coverage.known("m4"), false);
  const held = messages(1, 2, 3, 5, 9, 10);
  assertEquals(coverage.preview([], held), {
    deleted: held.map(({ id }) => id),
  });
  assertEquals(coverage.ranges(), []);
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.next, undefined);
});

Deno.test("a rowless acquired head still owns its opaque continuation", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b7", 8), [], changed);
  coverage.remove("m8");
  const read = coverage.leasePage();
  assertEquals(read?.before, "b7");
  read!.extend(page(null, 7));
  read!.release();
  assertEquals(coverage.current("m7"), true);
  assertEquals(coverage.next, null);
});

Deno.test("an earlier-page lease retains its range through both eviction paths, then releases it", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b7", 8, 9), [], changed);
  coverage.extend("range:m9", "b7", "b5", messages(6, 7));
  const read = coverage.leasePage()!;
  const ordered = messages(6, 7, 8, 9).map(({ id }) => id);
  const removed = new Set(["m6", "m7"]);
  coverage.trim(ordered, removed);
  coverage.evict(ordered, removed);
  assertEquals(read.current(), true);
  assertEquals(coverage.ranges()[0].next, "b5");
  assertEquals(read.extend(page("b3", 4, 5)), { joined: false, deleted: [] });
  read.release();
  coverage.trim(["m4", "m5", ...ordered], new Set(["m4", "m5", ...removed]));
  assertEquals(coverage.ranges()[0].next, "b7");
  assertEquals(coverage.known("m7"), false);
});

Deno.test("a viewport lease protects its bounded slice, not the intervening history", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b7", 8, 9), [], changed);
  coverage.extend("range:m9", "b7", "b5", messages(6, 7));
  coverage.extend("range:m9", "b5", null, messages(4, 5));
  coverage.leaseAnchor(["m4", "m5"]);
  const ordered = messages(4, 5, 6, 7, 8, 9).map(({ id }) => id);
  coverage.trim(ordered, new Set(ordered.slice(0, 4)));
  assertEquals(coverage.gaps(), [{ key: "gap:m5", older: "m5", newer: "m8" }]);
  assertEquals(coverage.current("m4"), true);
  assertEquals(coverage.known("m6"), false);
  coverage.leaseAnchor([]);
  coverage.trim(ordered, new Set(ordered.slice(0, 4)));
  assertEquals(coverage.known("m4"), false);
});

Deno.test("a replaced range cannot accept its old page even when its key and cursor repeat", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b7", 8, 9), [], changed);
  const old = coverage.leasePage()!;
  coverage.head(page("b7", 8, 9), messages(8, 9), changed);
  assertEquals(old.current(), false);
  assertEquals(old.extend(page(null, 1, 2)), undefined);
  old.release();
  const next = coverage.leasePage()!;
  assertEquals(next.before, "b7");
  assertEquals(next.extend(page(null, 6, 7)), { joined: false, deleted: [] });
  next.release();
});

Deno.test("warm retention keeps a disjoint reading slice current and resumes at the trimmed frontier", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b7", 8, 9), [], changed);
  coverage.extend("range:m9", "b7", "b5", messages(6, 7));
  coverage.extend("range:m9", "b5", "b3", messages(4, 5));
  coverage.extend("range:m9", "b3", null, messages(1, 2, 3));
  coverage.trim(
    messages(1, 2, 3, 4, 5, 6, 7, 8, 9).map(({ id }) => id),
    new Set(["m3", "m4", "m5", "m6", "m7"]),
  );
  assertEquals(coverage.gaps(), [
    { key: "gap:m2", newer: "m8", older: "m2" },
  ]);
  assertEquals(coverage.current("m2"), true);
  assertEquals(coverage.known("m7"), false);
  assertEquals(coverage.ranges()[0].next, "b7");
  assertEquals(
    coverage.extend("range:m9", "b7", "b5", messages(6, 7)).deleted,
    [],
  );
  assertEquals(coverage.current("m2"), true);
});

Deno.test("overlap joins the head to its acquired cursor chain", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b8", 8, 9), [], changed);
  coverage.extend("range:m9", "b8", "b6", messages(6, 7));
  assertEquals(coverage.head(page("b9", 9, 10), messages(6, 7, 8, 9), same), {
    joined: true,
    deleted: [],
  });
  assertEquals(coverage.ranges(), [
    { key: "range:m10", first: "m6", last: "m10", next: "b6" },
  ]);
  assertEquals(coverage.next, "b6");
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.current("m6"), true);
  assertEquals(coverage.current("m10"), true);
});

Deno.test("only the same authority can join by cursor adjacency", () => {
  for (const authority of [same, changed]) {
    const coverage = createAcquiredRange();
    coverage.head(page("b8", 8, 9), [], changed);
    coverage.extend("range:m9", "b8", "b6", messages(6, 7));
    const held = messages(6, 7, 8, 9);
    assertEquals(coverage.head(page("b8", 10, 11), held, authority), {
      joined: authority.same,
      deleted: [],
    });
    assertEquals(coverage.known("m6"), true);
    assertEquals(coverage.current("m6"), authority.same);
    assertEquals(coverage.next, authority.same ? "b6" : undefined);
    assertEquals(
      coverage.gaps(),
      authority.same ? [] : [
        { key: "gap:m9", newer: "m10", older: "m9" },
      ],
    );
  }
});

Deno.test("a bridge joins on an acquired cursor and reuses native exhaustion", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b3", 3, 4), [], changed);
  coverage.extend("range:m4", "b3", null, messages(1, 2));
  coverage.head(page("b9", 9, 10), messages(1, 2, 3, 4), same);
  assertEquals(coverage.extend("range:m10", "b9", "b3", messages(5, 6, 7, 8)), {
    joined: true,
    deleted: [],
  });
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.next, null);
  assertEquals(coverage.current("m1"), true);
});

Deno.test("an authority change keeps IDs and exhaustion but retires cursors and their proof", () => {
  const coverage = createAcquiredRange();
  coverage.head(page(null, 1, 2), [], changed);
  coverage.head(page("b5", 5, 6), messages(1, 2), same);
  coverage.head(page("b8", 8, 9), messages(1, 2, 5, 6), changed);
  assertEquals(coverage.ranges(), [
    { key: "range:m9", first: "m8", last: "m9", next: "b8" },
    { key: "range:m6", first: "m5", last: "m6", next: undefined },
    { key: "range:m2", first: "m1", last: "m2", next: null },
  ]);
  assertEquals(coverage.gaps().map((gap) => gap.key), ["gap:m6", "gap:m2"]);
  assertEquals(coverage.known("m1"), true);
  assertEquals(coverage.current("m1"), false);
  assertEquals(coverage.current("m6"), false);
  assertEquals(coverage.current("m9"), true);
  assertEquals(coverage.next, undefined);
});

Deno.test("a changed head joins by ID without certifying its old prefix", () => {
  const coverage = createAcquiredRange();
  coverage.head(page(null, 1, 2, 3), [], changed);
  const held = messages(1, 2, 3);
  assertEquals(coverage.head(page("b3", 3, 4), held, changed), {
    joined: true,
    deleted: [],
  });
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.next, "b3");
  assertEquals(coverage.known("m2"), true);
  assertEquals(coverage.current("m2"), false);
  coverage.extend("range:m4", "b3", null, messages(1, 2));
  assertEquals(coverage.current("m2"), true);
  assertEquals(coverage.next, null);
});

Deno.test("only absent committed IDs within closed head coverage are deleted", () => {
  const coverage = createAcquiredRange();
  const held = messages(1, 2, 3, 4, 5, 6);
  coverage.head(page("b1", 1, 2, 3, 4, 5), [], changed);
  assertEquals(coverage.head(page("b3", 3, 5), held, same).deleted, [
    "m4",
    "m6", // Live committed row: not previously part of a page link.
  ]);
  assertEquals(coverage.known("m4"), false);
  assertEquals(coverage.current("m4"), false);
  assertEquals(coverage.known("m1"), true);
  assertEquals(coverage.head(page(null, 3), held, changed).deleted, [
    "m1",
    "m2",
    "m4",
    "m5",
    "m6",
  ]);
  assertEquals(
    coverage.head(page(null), held, changed).deleted,
    held.map((m) => m.id),
  );
  assertEquals(coverage.ranges(), []);
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.next, null);
  coverage.clear();
  assertEquals(coverage.next, undefined);
});

Deno.test("a bridge grows without timestamp-only joining and keeps its gap key until overlap", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b1", 1, 2, 3), [], changed);
  coverage.head(page("b9", 9, 10), messages(1, 2, 3), same);
  assertEquals(coverage.gaps(), [{ key: "gap:m3", newer: "m9", older: "m3" }]);
  assertEquals(coverage.next, undefined);
  assertThrows(() => coverage.extend("range:m10", "wrong", null, []));
  assertEquals(coverage.extend("range:m10", "b9", "b6", messages(6, 7, 8)), {
    joined: false,
    deleted: [],
  });
  assertEquals(coverage.gaps(), [{ key: "gap:m3", newer: "m6", older: "m3" }]);
  assertEquals(coverage.extend("range:m10", "b6", "b3", messages(3, 4, 5)), {
    joined: true,
    deleted: [],
  });
  assertEquals(coverage.next, "b1");
  assertEquals(coverage.gaps(), []);
});

Deno.test("catchup for the older range cannot close the gap before a raw overlap", () => {
  const coverage = createAcquiredRange();
  coverage.head(page(null, 3), [], changed);
  coverage.head(page("b9", 9, 10), messages(3), same);
  const first = coverage.leasePage()!;
  assertEquals(first.extend(page("b6", 6, 7, 8), { bodies: messages(3) }), {
    joined: false,
    deleted: [],
  });
  first.release();
  assertEquals(coverage.gaps(), [{ key: "gap:m3", older: "m3", newer: "m6" }]);
  assertEquals(coverage.current("m3"), true);

  const second = coverage.leasePage()!;
  assertEquals(second.before, "b6");
  assertEquals(second.extend(page(null, 3, 4, 5)), {
    joined: true,
    deleted: [],
  });
  second.release();
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.next, null);
  assertEquals(coverage.current("m4"), true);
  assertEquals(coverage.current("m5"), true);
});

Deno.test("a raw head cannot join on an ID held only as catchup content", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b8", 8, 9), [], changed);
  const read = coverage.leasePage()!;
  assertEquals(read.extend(page("b6", 6, 7), { bodies: messages(12) }), {
    joined: false,
    deleted: [],
  });
  read.release();
  assertEquals(coverage.current("m12"), true);

  assertEquals(
    coverage.head(page("b12", 12, 13), messages(6, 7, 8, 9, 12), same),
    { joined: false, deleted: [] },
  );
  assertEquals(coverage.gaps(), [{ key: "gap:m9", older: "m9", newer: "m12" }]);
  assertEquals(coverage.frontier, "b12");
});

Deno.test("a raw head overlaps an uninterrupted live tail after its raw page was trimmed", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b8", 8, 9), [], changed);
  for (const message of messages(10, 11, 12)) coverage.observe(message, true);
  const ordered = messages(8, 9, 10, 11, 12).map(({ id }) => id);
  coverage.trim(ordered, new Set(["m8", "m9"]));
  assertEquals(coverage.head(page("b12", 12, 13), messages(10, 11, 12), same), {
    joined: true,
    deleted: [],
  });
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.frontier, "b12");
});

Deno.test("observed replay content does not witness raw overlap", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b8", 8, 9), [], changed);
  coverage.observe(messages(12)[0], false);
  assertEquals(coverage.current("m12"), true);
  assertEquals(coverage.head(page("b12", 12, 13), messages(8, 9, 12), same), {
    joined: false,
    deleted: [],
  });
  assertEquals(coverage.gaps(), [{ key: "gap:m9", older: "m9", newer: "m12" }]);
});

Deno.test("a raw bridge cursor still joins when the page carries catchup content", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b3", 3, 4), [], changed);
  coverage.extend("range:m4", "b3", null, messages(1, 2));
  coverage.head(page("b9", 9, 10), messages(1, 2, 3, 4), same);
  const read = coverage.leasePage()!;
  assertEquals(read.extend(page("b3", 5, 6, 7, 8), { bodies: messages(11) }), {
    joined: true,
    deleted: [],
  });
  read.release();
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.next, null);
  assertEquals(coverage.current("m1"), true);
  assertEquals(coverage.current("m11"), true);
});

Deno.test("only raw bounds establish absence, and an admitted upsert survives it", () => {
  const coverage = createAcquiredRange();
  coverage.head(page(null, 1, 2, 3, 4, 5), [], changed);
  coverage.head(page("b8", 8, 9), messages(1, 2, 3, 4, 5), changed);
  const read = coverage.leasePage()!;
  assertEquals(read.extend(page("b4", 4, 6, 7), { bodies: messages(1, 5) }), {
    joined: true,
    deleted: [],
  });
  read.release();
  assertEquals(coverage.current("m5"), true);
  assertEquals(coverage.known("m2"), true);
  assertEquals(coverage.known("m3"), true);
});

Deno.test("bridge deletion respects its exclusive upper boundary and an exhausted lower bound", () => {
  const coverage = createAcquiredRange();
  coverage.head(page(null, 1, 2, 3, 4, 5), [], changed);
  coverage.head(page("b8", 8, 9), messages(1, 2, 3, 4, 5), changed);
  coverage.extend("range:m9", "b8", "b4", messages(4, 6, 7));
  assertEquals(coverage.known("m5"), false);
  assertEquals(coverage.known("m3"), true);
  assertEquals(coverage.current("m4"), true);
  assertEquals(coverage.extend("range:m9", "b4", null, []), {
    joined: false,
    deleted: ["m1", "m2", "m3"],
  });
  assertEquals(coverage.current("m4"), true);
  assertEquals(coverage.current("m8"), true);
  assertEquals(coverage.next, null);
});

Deno.test("exhausting a disjoint bridge deletes the stale range without joining", () => {
  const coverage = createAcquiredRange();
  coverage.head(page(null, 1, 2), [], changed);
  coverage.head(page("b8", 8, 9), messages(1, 2), changed);
  assertEquals(coverage.extend("range:m9", "b8", null, messages(6, 7)), {
    joined: false,
    deleted: ["m1", "m2"],
  });
  assertEquals(coverage.gaps(), []);
  assertEquals(coverage.ranges(), [
    { key: "range:m9", first: "m6", last: "m9", next: null },
  ]);
});

Deno.test("crossing a range's newest position without identity proof does not join", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b1", 1, 3), [], changed);
  coverage.head(page("b8", 8, 9), messages(1, 3), same);
  assertEquals(coverage.extend("range:m9", "b8", "b2", messages(2, 4)), {
    joined: false,
    deleted: ["m3"],
  });
  assertEquals(coverage.gaps(), [{ key: "gap:m1", newer: "m2", older: "m1" }]);
});

Deno.test("warm parking and cursor retirement stay local to the evicted range", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b3", 3, 4), [], changed);
  coverage.extend("range:m4", "b3", null, messages(1, 2));
  coverage.head(page("b8", 8, 9), messages(1, 2, 3, 4), same);
  coverage.extend("range:m9", "b8", "b6", messages(6, 7));
  const visited = new Set<string>();
  coverage.visit(new Set(["m1", "m8"]), visited);
  assertEquals([...visited].sort(), ["m1", "m2", "m8", "m9"]);
  assertEquals(
    coverage.evict(
      ["m1", "m2", "m3", "m4", "m6", "m7", "m8", "m9"],
      new Set(["m2", "m7"]),
    ),
    ["m1", "m6"],
  );
  assertEquals(coverage.ranges().map((range) => range.next), ["b8", "b3"]);
  assertEquals(coverage.current("m6"), false);
  assertEquals(coverage.current("m7"), false);
  assertEquals(coverage.current("m8"), true);
  coverage.evict(["m8", "m9"], new Set(["m9"]));
  assertEquals(coverage.ranges().map((range) => range.next), [undefined, "b3"]);
});

Deno.test("window names the deepest page boundary inside the row limit", () => {
  const coverage = createAcquiredRange();
  assertEquals(coverage.window(10), undefined);
  coverage.head(page("b7", 8, 9), [], changed);
  coverage.extend("range:m9", "b7", "b5", messages(6, 7));
  coverage.extend("range:m9", "b5", null, messages(4, 5));
  // Everything fits, so the end of history is known.
  assertEquals(coverage.window(10), { first: "m4", older: null });
  // Five rows reach into the oldest page but not to its boundary.
  assertEquals(coverage.window(5), { first: "m6", older: "b5" });
  assertEquals(coverage.window(2), { first: "m8", older: "b7" });
});

Deno.test("window counts live rows and reports an unknown cursor when they hide every boundary", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b7", 8, 9), [], changed);
  for (const message of messages(10, 11, 12)) coverage.observe(message, true);
  assertEquals(coverage.window(5), { first: "m8", older: "b7" });
  assertEquals(coverage.window(3), { first: "m10", older: undefined });
});

Deno.test("a session watched from its empty start keeps the known end of history", () => {
  const coverage = createAcquiredRange();
  coverage.head(page(null), [], changed);
  for (const message of messages(1, 2, 3)) coverage.observe(message, true);
  assertEquals(coverage.window(5), { first: "m1", older: null });
  // Rows beyond the limit exist, so the start is no longer inside the window.
  assertEquals(coverage.window(2), { first: "m2", older: undefined });
});

Deno.test("window excludes rows kept from an earlier, unproven page", () => {
  const coverage = createAcquiredRange();
  coverage.head(page("b5", 6, 7), [], changed);
  // A changed source overlaps m7 but no longer proves m6.
  coverage.head(page("b6", 7, 8), messages(6, 7), changed);
  assertEquals(coverage.known("m6"), true);
  assertEquals(coverage.current("m6"), false);
  assertEquals(coverage.window(10), { first: "m7", older: "b6" });
  // A removed oldest row leaves the page boundary valid.
  coverage.remove("m7");
  assertEquals(coverage.window(10), { first: "m8", older: "b6" });
});

Deno.test("a saved window with an unknown cursor installs without inventing a boundary", () => {
  const coverage = createAcquiredRange();
  coverage.head({ items: messages(8, 9), older: undefined }, [], changed);
  assertEquals(coverage.next, undefined);
  assertEquals(coverage.frontier, undefined);
  assertEquals(coverage.current("m8"), true);
  assertEquals(coverage.leasePage(), undefined);
  assertEquals(coverage.window(10), { first: "m8", older: undefined });
});
