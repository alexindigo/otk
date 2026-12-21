// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { ContentReplay } from "@otk/harness";

Deno.test("archive witnesses track only body identities within one replay epoch", () => {
  const replay = new ContentReplay({
    replayops: 10,
    replaybytes: 10000,
    nonce: () => crypto.randomUUID(),
    emit() {},
  });
  const before = replay.clock("s");
  assertEquals(replay.revisions("s", ["captured"]), { captured: 0 });
  replay.publish("s", { op: "message.remove", messageID: "other" });
  replay.publish("s", { op: "session.error", error: "unrelated" });
  assertEquals(replay.revisions("s", ["captured"]), { captured: 0 });
  replay.publish("s", {
    op: "part.remove",
    messageID: "captured",
    partID: "p",
  });
  assertEquals(replay.revisions("s", ["captured"]), { captured: 3 });
  assertEquals(replay.clock("s").epoch, before.epoch);
  replay.reset("s");
  assertEquals(replay.clock("s").epoch === before.epoch, false);
  assertEquals(replay.revisions("s", ["captured"]), { captured: 0 });
});

Deno.test("archive custody survives view retirement without keeping browser replay", () => {
  const events: unknown[] = [];
  const replay = new ContentReplay({
    replayops: 10,
    replaybytes: 10000,
    nonce: () => crypto.randomUUID(),
    emit: (...args) => events.push(args),
  });
  replay.subscribed("s", true);
  replay.publish("s", { op: "message.remove", messageID: "archived" });
  replay.publish("s", { op: "message.remove", messageID: "unrelated" });
  const clock = replay.clock("s");
  const version = replay.version("s");
  const first = replay.retainWitness("s", ["archived"]);
  const second = replay.retainWitness("s", ["another"]);
  replay.subscribed("s", false);
  assertEquals(replay.retireView("s"), true);
  assertEquals(replay.clock("s").epoch, clock.epoch);
  assertEquals(first.matches(clock.epoch, { archived: 1 }), true);
  const forgotten = replay.revisions("s", ["unrelated"]);
  assertEquals(forgotten.unrelated > 2, true);
  replay.observeWitness("s", "unrelated");
  assertEquals(first.matches(clock.epoch, { archived: 1 }), true);
  assertEquals(replay.revisions("s", ["unrelated"]), forgotten);
  replay.observeWitness("s", "archived");
  assertEquals(first.matches(clock.epoch, { archived: 1 }), false);
  assertEquals(second.matches(clock.epoch, { another: 0 }), true);
  assertEquals(events.length, 2);
  replay.subscribed("s", true);
  assertEquals(replay.since("s", { clock, version }), undefined);
  assertEquals(first.release(), false);
  replay.invalidate("s");
  assertEquals(second.signal.aborted, true);
  assertEquals(second.release(), false);
});

Deno.test("last abandoned archive releases the scalar witness; native loss fences all handles", () => {
  const replay = new ContentReplay({
    replayops: 10,
    replaybytes: 10000,
    nonce: () => crypto.randomUUID(),
    emit() {},
  });
  const clock = replay.clock("s");
  const witness = replay.retainWitness("s", ["archived"]);
  assertEquals(replay.retireView("s"), true);
  assertEquals(witness.release(), true);
  assertEquals(witness.matches(clock.epoch, { archived: 0 }), false);
  assertEquals(replay.retireView("s"), false);
  assertEquals(replay.clock("s").epoch === clock.epoch, false);

  const second = replay.retainWitness("s", ["archived"]);
  replay.disconnectWitnesses();
  assertEquals(second.signal.aborted, true);
  assertEquals(second.release(), false);
});
