// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { markdown } from "@otk/content";
import type {
  AssistantMessage,
  ContentClock,
  ContentOp,
  MessagePage,
} from "@otk/protocol";
import { ManualClock } from "../../support/manual-clock.ts";
import { testPublication } from "../../support/transcript-publication.ts";

const id = "fixture/session", messageID = "reply", partID = "text";
const text = { id: partID, kind: "text", synthetic: false } as const;
const reply: AssistantMessage = {
  id: messageID,
  sessionID: id,
  role: "assistant",
  time: { created: 1 },
  agent: "fixture",
  model: { provider: "fixture", model: "scripted" },
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  cost: 0,
  interrupted: false,
  parts: [],
};

function fixture() {
  const events: { event: ContentOp; clock?: ContentClock }[] = [];
  const publication = testPublication(undefined, (_id, event, clock) => {
    events.push({ event, clock });
  });
  publication.subscriptions(id, 1);
  publication.publish(id, { op: "message.upsert", message: reply });
  publication.publish(id, {
    op: "part.upsert",
    messageID,
    part: publication.open(id, messageID, text, ""),
  });
  return { publication, events };
}

Deno.test("lineBatch shares one numbered complete-line view between live, page capture and reconnect", () => {
  const timers = new ManualClock();
  using _timers = timers.install();
  const { publication, events } = fixture();
  try {
    const from = {
      clock: publication.replay.clock(id),
      version: publication.replay.version(id),
    };
    const capture = publication.replay.capture(id);
    for (const delta of ["complete ", "\ud83d", "\ude00\r", "\nheld"]) {
      assert(publication.append(id, messageID, partID, delta));
    }
    assertEquals(events.length, 2);
    timers.runNext();
    const suffix = events[2].event;
    assert(suffix.op === "part.blocks");
    assertEquals(suffix.blocks, markdown("complete 😀\r\n"));
    assertEquals(
      publication.source(partID, id, messageID),
      "complete 😀\r\nheld",
    );
    publication.checkpoint(id);
    const replacement = events[3].event;
    assert(replacement.op === "part.upsert");
    assertEquals(publication.overlay(reply).parts, [replacement.part]);
    const sealed = capture.seal();
    assertEquals(sealed.events, [events[2], events[3]]);
    const recovering: MessagePage["recovering"] = [];
    const [patch, checkpoint] = sealed.events;
    assertEquals(publication.pageCatchup([patch, checkpoint], recovering), [
      checkpoint,
    ]);
    assertEquals(recovering, []);
    assertEquals(publication.pageCatchup([patch], recovering), []);
    assertEquals(recovering, [{
      messageID,
      partID,
      generation: suffix.stream.generation,
    }]);
    assertEquals(publication.replay.since(id, from)?.events, [
      events[2],
      events[3],
    ]);
    assertEquals(events.map(({ clock }) => clock?.seq), [1, 2, 3, 4]);
    assert(events.every(({ clock }) => clock?.epoch === from.clock.epoch));
  } finally {
    publication.stop();
  }
});

for (
  const ending of [
    "part",
    "reply",
    "idle",
    "aborted",
    "error",
    "deleted",
  ] as const
) {
  Deno.test(`terminal transition ${ending} publishes the held tail first`, () => {
    const timers = new ManualClock();
    using _timers = timers.install();
    const { publication, events } = fixture();
    try {
      assert(
        publication.append(id, messageID, partID, "first line\nlast line"),
      );
      if (ending === "part") {
        publication.publish(id, {
          op: "part.upsert",
          messageID,
          part: publication.partEnded(
            id,
            messageID,
            text,
            "first line\nlast line",
          ),
        });
      } else if (ending === "reply") {
        publication.publish(id, {
          op: "message.upsert",
          message: { ...reply, terminal: true },
        });
        assertEquals(events[3].event.op, "message.upsert");
      } else if (ending === "error") {
        publication.publish(id, {
          op: "session.error",
          error: "Execution failed",
        });
        assertEquals(events[3].event.op, "session.error");
      } else {
        publication.sessionEnded(id, ending);
        publication.sessionEnded(id, ending);
        assertEquals(events.length, 3);
      }
      const tail = events[2];
      assert(
        tail.event.op === "part.blocks" || tail.event.op === "part.upsert",
      );
      assert(JSON.stringify(tail.event).includes("last line"));
      assertEquals(tail.clock?.seq, 3);
      assertEquals(timers.pending, 0);
      if (ending === "deleted" || ending === "part" || ending === "reply") {
        assertEquals(publication.source(partID, id, messageID), undefined);
      }
    } finally {
      publication.stop();
    }
  });
}

Deno.test("recovery replaces at a checkpoint without publishing uncertain bytes or losing exact raw source", () => {
  const timers = new ManualClock();
  using _timers = timers.install();
  const { publication, events } = fixture();
  try {
    assert(publication.append(id, messageID, partID, "line\r\ntrusted"));
    const old = publication.replay.clock(id);
    publication.disconnect();
    publication.invalidate();
    publication.rebind(() => {});
    publication.checkpoint(id);
    assert(publication.append(id, messageID, partID, " speculative\n"));
    publication.sessionEnded(id, "idle");
    assert(!JSON.stringify(events).includes("speculative"));
    assert(JSON.stringify(events.at(-1)).includes("trusted"));
    assertEquals(events.at(-1)?.clock, {
      epoch: publication.replay.clock(id).epoch,
      seq: 2,
    });
    assert(events.at(-1)?.clock?.epoch !== old.epoch);

    const exact = "line\r\ntrusted recovery\nlast";
    const checkpoint = publication.observePart(
      id,
      messageID,
      text,
      () => ({ text: exact }),
    );
    assertEquals(checkpoint.stream?.mode, "replace");
    assertEquals(checkpoint.blocks, markdown("line\r\ntrusted recovery\n"));
    assertEquals(publication.source(partID, id, messageID), exact);
    assert(!publication.append(id, messageID, partID, "not an append seed"));
    publication.publish(id, {
      op: "message.upsert",
      message: { ...reply, parts: [checkpoint] },
    });
    assert(!JSON.stringify(events.at(-1)).includes("last"));
    publication.publish(id, {
      op: "message.upsert",
      message: { ...reply, terminal: true },
    });
    const terminal = events.at(-2)?.event;
    assert(terminal?.op === "part.upsert" && terminal.part.kind === "text");
    assertEquals(terminal.part.blocks, markdown(exact));
  } finally {
    publication.stop();
  }
});
