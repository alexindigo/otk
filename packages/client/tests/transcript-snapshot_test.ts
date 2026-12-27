// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type {
  ClockedContent,
  ContentClock,
  ContentSession,
  Message,
  TranscriptPosition,
} from "@otk/protocol";
import { emptyContent } from "../reduce.ts";
import {
  advanceContiguousClock,
  continuesFrom,
  createBodyWitness,
  currentSessionFacts,
  savedBaselinePage,
  transcriptFacts,
} from "../transcript-snapshot.ts";

const clock = (seq: number, epoch = "e"): ContentClock => ({ epoch, seq });
const message = (id: string, created = 1): Message => ({
  id,
  sessionID: "s",
  role: "user",
  time: { created },
  parts: [],
});
const info: ContentSession = {
  id: "s",
  directory: "/p",
  projectID: "p",
  title: "Title",
  archived: false,
  time: { created: 1, updated: 1 },
};
const here: TranscriptPosition = {
  clock: clock(4),
  version: { generation: 1, revision: 2 },
};

Deno.test("the clock advances by exactly one change", () => {
  assertEquals(advanceContiguousClock(clock(4), clock(5)), clock(5));
  assertEquals(advanceContiguousClock(clock(4), clock(4)), clock(4));
  assertEquals(advanceContiguousClock(clock(4), clock(2)), clock(4));
  assertEquals(advanceContiguousClock(clock(4), clock(6)), undefined);
  assertEquals(advanceContiguousClock(clock(4), clock(5, "f")), undefined);
  assertEquals(advanceContiguousClock(undefined, clock(1)), undefined);
});

Deno.test("missed changes must continue exactly from the held position", () => {
  const change = (seq: number, epoch?: string): ClockedContent => ({
    clock: clock(seq, epoch),
    event: { op: "message.remove", messageID: "m" },
  });
  const delta = (events: ClockedContent[], end = 4 + events.length) => ({
    from: here,
    clock: clock(end),
    events,
  });
  assertEquals(continuesFrom(here, delta([])), true);
  assertEquals(continuesFrom(here, delta([change(5), change(6)])), true);
  assertEquals(continuesFrom(undefined, delta([])), false);
  assertEquals(continuesFrom(here, undefined), false);
  assertEquals(continuesFrom(here, delta([change(6)], 6)), false);
  assertEquals(continuesFrom(here, delta([change(4)], 4)), false);
  assertEquals(continuesFrom(here, delta([change(5, "f")])), false);
  // The end must be the last change, not a claim about more.
  assertEquals(continuesFrom(here, delta([change(5)], 7)), false);
  assertEquals(
    continuesFrom(
      { ...here, version: { generation: 1, revision: 3 } },
      delta([]),
    ),
    false,
  );
  assertEquals(
    continuesFrom(
      here,
      delta([{
        clock: clock(5),
        event: { op: "stream.reconcile" } as ClockedContent["event"],
      }]),
    ),
    false,
  );
});

Deno.test("a body keeps its digest only while it is the delivered object", () => {
  const bodies = createBodyWitness();
  const a = message("a"), b = message("b"), shorter = message("c");
  const longer = { ...shorter, time: { created: 9 } } as Message;
  bodies.note(a, { ...a }, "da");
  bodies.note(b, b, "db");
  bodies.note(longer, shorter, "dc");
  bodies.note(undefined, a, "x");
  assertEquals(bodies.digest(a), "da");
  // The screen kept something else than the server sent.
  assertEquals(bodies.digest(longer), undefined);

  const offered = bodies.offer([a, b, longer], 10);
  assertEquals(bodies.list(offered).sort(), [["a", "da"], ["b", "db"]]);
  assertEquals([...bodies.offer([a, b], 1).keys()], ["b"]);
  assertStrictEquals(bodies.held(offered, "a", "da"), a);
  assertEquals(bodies.held(offered, "a", "other"), undefined);
  assertEquals(bodies.held(offered, "c", "dc"), undefined);
  assertEquals(bodies.digest({ ...a } as Message), undefined);
  bodies.clear();
  assertEquals(bodies.offer([a, b], 10).size, 0);
});

Deno.test("saved session facts follow live changes, not the first read", () => {
  const facts = currentSessionFacts(
    {
      ...info,
      revert: { boundaryID: "old", messageIDs: [], files: [] },
      selection: { agent: "plan" },
    },
    { ...emptyContent(), revert: null, error: "stopped" },
  );
  assertEquals(facts.revert, undefined);
  assertEquals(facts.error, "stopped");
  assertEquals(facts.selection, { agent: "plan" });
});

Deno.test("transcript facts keep the shown turns, and a position only with proof", () => {
  const items = [message("m1"), message("m2")];
  const input = {
    items,
    info,
    content: emptyContent(),
    questionTurns: ["m1", "gone"].map((turnID) => ({
      turnID,
      firstID: turnID,
      lastID: turnID,
      calls: [],
    })),
    position: here,
    window: { first: "m2", older: undefined },
    boundary: (turnID: string) =>
      turnID === "m2" ? { turnID, complete: true } : undefined,
    digest: (item: Message) => item.id === "m1" ? "d1" : undefined,
  };
  const facts = transcriptFacts(input);
  assertEquals(facts.questionTurns?.map(({ turnID }) => turnID), ["m1"]);
  assertEquals(facts.digests, { m1: "d1" });
  assertEquals(facts.resume, {
    position: here,
    first: "m2",
    older: undefined,
    boundaries: [{ turnID: "m2", complete: true }],
  });
  assertEquals(
    transcriptFacts({ ...input, position: undefined }).resume,
    undefined,
  );
  assertEquals(
    transcriptFacts({ ...input, window: undefined }).resume,
    undefined,
  );
  assertEquals(
    transcriptFacts({
      ...input,
      content: {
        ...emptyContent(),
        recovering: [{ messageID: "m2", partID: "p", generation: 1 }],
      },
    }).resume,
    undefined,
  );
});

Deno.test("a saved baseline holds only proven rows and their boundaries", () => {
  const items = [message("m1", 1), message("m2", 2), message("m3", 3)];
  const saved = {
    sessionID: "s",
    items,
    bytes: 1,
    viewedAt: 1,
    info,
    questionTurns: ["m2", "m3"].map((turnID) => ({
      turnID,
      firstID: turnID,
      lastID: turnID,
      calls: [],
    })),
    resume: {
      position: here,
      first: "m2",
      older: "before:m2",
      boundaries: [{ turnID: "m2", complete: true }],
    },
  };
  const page = savedBaselinePage(saved);
  assertEquals(page?.items.map(({ id }) => id), ["m2", "m3"]);
  assertEquals(page?.older, "before:m2");
  assertEquals(page?.clock, here.clock);
  assertEquals(page?.version, here.version);
  assertEquals(page?.turns, {
    m2: { boundary: { turnID: "m2", complete: true } },
  });
  assertEquals(page?.questionTurns?.map(({ turnID }) => turnID), ["m2"]);
  assertEquals(savedBaselinePage({ ...saved, info: undefined }), undefined);
  assertEquals(savedBaselinePage({ ...saved, resume: undefined }), undefined);
  assertEquals(savedBaselinePage({ ...saved, items: [items[0]] }), undefined);
});
