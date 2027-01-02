// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { markdown } from "@otk/content";
import type {
  AssistantMessage,
  ContentClock,
  ContentOp,
  MessagePage,
} from "@otk/protocol";
import {
  heldOperation,
  heldPageItems,
} from "../../../core/held-transcript-input.ts";
import { ManualClock } from "../../support/manual-clock.ts";
import { fixturePage } from "../../support/message-pages.ts";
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
    assert(JSON.stringify(events.at(-1)).includes("trusted"));
    const released = events.length;
    publication.invalidate();
    assertEquals(events.length, released);
    publication.rebind(() => {});
    publication.checkpoint(id);
    assert(publication.append(id, messageID, partID, " speculative\n"));
    publication.sessionEnded(id, "idle");
    assert(!JSON.stringify(events).includes("speculative"));
    assert(JSON.stringify(events.at(-1)).includes("trusted"));
    assertEquals(events.at(-1)?.clock, {
      epoch: publication.replay.clock(id).epoch,
      seq: 1,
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

Deno.test("offscreen raw retention keeps its trusted prefix through recovery and never takes a browser append clock", () => {
  const timers = new ManualClock();
  using _timers = timers.install();
  const { publication, events } = fixture();
  const writes: ContentOp[] = [];
  publication.bindRetention((_id, input, existing) => {
    assert(existing);
    writes.push(heldOperation(input));
  });
  try {
    publication.subscriptions(id, 0);
    assert(publication.append(id, messageID, partID, "whole raw line"));
    assertEquals(events.length, 2);
    timers.runNext();
    const raw = writes.at(-1);
    assert(raw?.op === "part.upsert" && raw.part.kind === "text");
    assertEquals(raw.part.blocks, markdown("whole raw line"));
    assertEquals(raw.part.stream, undefined);
    assertEquals(publication.part(id, messageID, partID)?.blocks, []);
    const held = { ...reply, parts: [raw.part] };
    const preview = publication.heldPreview(held).parts[0];
    assert(preview.kind === "text");
    assertEquals(preview.blocks, []);
    assertEquals(preview.stream, undefined);
    publication.disconnect();
    assertEquals(publication.heldPreview(held).parts[0], raw.part);
    publication.invalidate();
    publication.rebind(() => {});
    assert(publication.append(id, messageID, partID, "uncertain"));
    const retained = publication.observePart(id, messageID, text, () => ({
      text: "short",
    }));
    const page = fixturePage(id, [{ ...reply, parts: [retained] }]);
    const items = heldPageItems(publication.rawPage(page), []);
    assertEquals(items[0].parts, [raw.part]);
    timers.runNext();
    const recovered = writes.at(-1);
    assert(recovered?.op === "part.upsert");
    assertEquals(recovered.part, raw.part);
    assertEquals(events.length, 2);
    publication.release(id);
    // If the source was retired between capture and admission, keep the
    // previously held raw row instead of trusting the short browser part.
    assertEquals(heldPageItems(publication.rawPage(page), items), items);
  } finally {
    publication.stop();
  }
});

Deno.test("a session revision is not owner loss", () => {
  const { publication, events } = fixture();
  try {
    assert(publication.append(id, messageID, partID, "hidden by revert"));
    publication.invalidate(id);
    publication.release(id);
    publication.ownerLost();
    assertEquals(events.length, 2);
  } finally {
    publication.stop();
  }
});

Deno.test("an offscreen removal cancels a pending keyed raw write", () => {
  const timers = new ManualClock();
  using _timers = timers.install();
  const { publication, events } = fixture();
  const writes: ContentOp[] = [];
  publication.bindRetention((_id, input) => writes.push(heldOperation(input)));
  try {
    publication.subscriptions(id, 0);
    assert(publication.append(id, messageID, partID, "to remove"));
    const remove = { op: "part.remove", messageID, partID } as const;
    publication.retain(id, remove);
    assertEquals(timers.pending, 0);
    assertEquals(writes, [remove]);
    assertEquals(events.length, 2);
    assertEquals(publication.source(partID, id, messageID), undefined);
  } finally {
    publication.stop();
  }
});

Deno.test("stop clears both StreamBuffers and ContentReplay subscription state", () => {
  const { publication } = fixture();
  assertEquals(publication.subscribed(id), true);
  const fromBeforeStop = {
    clock: publication.replay.clock(id),
    version: publication.replay.version(id),
  };
  publication.publish(id, {
    op: "part.remove",
    messageID,
    partID: "p-before",
  });
  assertEquals(publication.replay.since(id, fromBeforeStop)?.events.length, 1);

  publication.stop();
  assertEquals(publication.subscribed(id), false);

  const fromAfterStop = {
    clock: publication.replay.clock(id),
    version: publication.replay.version(id),
  };
  publication.publish(id, {
    op: "part.remove",
    messageID,
    partID: "p-after",
  });
  assertEquals(publication.replay.since(id, fromAfterStop), undefined);
});
