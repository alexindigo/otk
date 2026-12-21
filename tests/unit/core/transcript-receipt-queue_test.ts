// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { TranscriptReceiptQueue } from "../../../core/requests/transcript-receipt-queue.ts";

function fixture(initial?: string) {
  let selected = initial;
  const socket = new AbortController();
  const turns: string[] = [];
  let active: (() => boolean) | undefined;
  let holds = 0, releases = 0, wakes = 0;
  const queue = new TranscriptReceiptQueue({
    selected: () => selected,
    signal: socket.signal,
    holdBackground(held) {
      assertEquals(active, undefined);
      holds++;
      active = held;
      return () => {
        releases++;
        active = undefined;
      };
    },
    wake: () => wakes++,
  });
  return {
    ticket(label: string, sessionID = label, predecessor?: Promise<void>) {
      const ticket = queue.register(sessionID, predecessor);
      void ticket.turn.then((granted) => {
        if (granted) turns.push(label);
      });
      return ticket;
    },
    select(sessionID?: string) {
      selected = sessionID;
      queue.pump();
    },
    abort: () => socket.abort(),
    held: () => active?.() ?? false,
    counts: () => ({ holds, releases, wakes }),
    async expect(...expected: string[]) {
      await Promise.resolve();
      assertEquals(turns, expected);
    },
  };
}

Deno.test("a ready lower receipt can be promoted past a hung fingerprint", async () => {
  const q = fixture();
  const hung = q.ticket("background");
  const current = q.ticket("selected");
  current.fingerprintReady();
  await q.expect();
  assertEquals(q.held(), false);

  q.select("selected");
  await q.expect("selected");
  assertEquals(q.held(), true);
  hung.fingerprintReady();
  await q.expect("selected");
  current.release();
  await q.expect("selected", "background");
  assertEquals(q.held(), false);
  hung.release();
  assertEquals(q.counts(), { holds: 1, releases: 1, wakes: 1 });
});

Deno.test("selection is re-read before dispatch; an in-flight receipt is not displaced", async () => {
  const q = fixture();
  const writing = q.ticket("writing", "same");
  writing.fingerprintReady();
  const old = q.ticket("old");
  const next = q.ticket("next", "same");
  q.select("old");
  assertEquals(q.held(), true);
  q.select("same");
  old.fingerprintReady();
  next.fingerprintReady();
  await q.expect("writing");

  writing.release();
  await q.expect("writing", "next");
  q.select("old");
  // The already granted selected turn stays occupied until its write settles.
  await q.expect("writing", "next");
  next.release();
  await q.expect("writing", "next", "old");
  old.release();
});

Deno.test("a selected receipt gets a separate turn while a lower write is in flight", async () => {
  const q = fixture("selected");
  const lower = q.ticket("writing");
  lower.fingerprintReady();
  const current = q.ticket("selected");
  const next = q.ticket("next", "selected");
  next.fingerprintReady();
  await q.expect("writing");
  current.fingerprintReady();
  await q.expect("writing", "selected");
  current.release();
  await q.expect("writing", "selected", "next");
  next.release();
  lower.release();
});

Deno.test("exact-intent and fingerprint readiness do not invert a selected receipt and its predecessor", async () => {
  for (const fingerprintFirst of [true, false]) {
    const q = fixture("selected");
    const predecessor = q.ticket("original");
    const fence = Promise.withResolvers<void>();
    const duplicate = q.ticket("duplicate", "selected", fence.promise);
    const later = q.ticket("later");
    later.fingerprintReady();
    if (fingerprintFirst) duplicate.fingerprintReady();
    assertEquals(q.held(), false);
    predecessor.fingerprintReady();
    await q.expect("original");

    // Intent readiness lifts priority even if the fingerprint is pending.
    fence.resolve();
    await fence.promise;
    assertEquals(q.held(), true);
    predecessor.release();
    if (!fingerprintFirst) {
      await q.expect("original");
      duplicate.fingerprintReady();
    }
    await q.expect("original", "duplicate");
    duplicate.release();
    await q.expect("original", "duplicate", "later");
    later.release();
  }
});

Deno.test("lower receipts are FIFO and failed, canceled and running tickets release their hold", async () => {
  const q = fixture();
  const failed = q.ticket("failed");
  const first = q.ticket("first");
  const second = q.ticket("second");
  second.fingerprintReady();
  await q.expect();
  failed.release();
  assertEquals(await failed.turn, false);
  await q.expect();
  first.fingerprintReady();
  await q.expect("first");
  first.release();
  await q.expect("first", "second");

  const canceled = q.ticket("canceled");
  canceled.fingerprintReady();
  q.abort();
  assertEquals(await canceled.turn, false);
  await q.expect("first", "second");
  assertEquals(q.counts().releases, 0);
  second.release();
  second.release();
  assertEquals(q.counts().releases, 1);
});
