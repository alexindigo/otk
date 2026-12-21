// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { ConnectionOutbox } from "../../../core/ws/outbox.ts";

function fixture() {
  const turns: Array<{ run(): void; waiting: boolean }> = [];
  const sent: string[] = [];
  const bulk = ["inbox-1", "inbox-2"];
  let buffered = 0;
  const outbox = new ConnectionOutbox({
    open: () => true,
    bufferedAmount: () => buffered,
    bufferedBulkLimit: 1,
    send: (value) => sent.push(value),
    nextBulk: () => {
      const packet = bulk.shift();
      return packet === undefined
        ? undefined
        : { packet, more: bulk.length > 0 };
    },
    defer(run, waiting) {
      const turn = { run, waiting };
      turns.push(turn);
      return () => {
        const at = turns.indexOf(turn);
        if (at >= 0) turns.splice(at, 1);
      };
    },
  });
  return { outbox, turns, sent, buffered: (value: number) => buffered = value };
}

Deno.test("outbox gives interactive data the next send before paced Inbox", () => {
  const { outbox, sent, turns, buffered } = fixture();
  buffered(1);
  outbox.bulkAvailable();
  turns.shift()!.run();
  assertEquals(sent, []);
  assertEquals(turns[0].waiting, true);
  outbox.immediate("native-ready");
  outbox.immediate("selected-result");
  assertEquals(sent, ["native-ready", "selected-result"]);
  buffered(0);
  turns.shift()!.run();
  assertEquals(sent, ["native-ready", "selected-result", "inbox-1"]);
  outbox.immediate("ping");
  turns.shift()!.run();
  assertEquals(sent, [
    "native-ready",
    "selected-result",
    "inbox-1",
    "ping",
    "inbox-2",
  ]);
  assertEquals(turns.length, 0);
});

Deno.test("outbox close retires pending transport work", () => {
  const { outbox, sent, turns } = fixture();
  outbox.bulkAvailable();
  outbox.close();
  outbox.immediate("late");
  outbox.bulkAvailable();
  assertEquals(turns, []);
  assertEquals(sent, []);
});
