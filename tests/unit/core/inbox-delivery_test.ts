// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { INBOX_PACKET_BYTES } from "@otk/protocol";
import { InboxDelivery } from "../../../core/ws/inbox-delivery.ts";

function fixture(credited: boolean) {
  let watched = 0, retired = 0, recovery = 0;
  const delivery = new InboxDelivery({
    wake() {},
    rebaseline: () => recovery++,
    watchCredit: () => {
      watched++;
      return () => retired++;
    },
  });
  delivery.credited = credited;
  return { delivery, counts: () => ({ watched, retired, recovery }) };
}

Deno.test("Inbox chunks are byte bounded and need the exact applied credit", () => {
  const { delivery, counts } = fixture(true);
  const shared = JSON.stringify("💬\n\0".repeat(12_000));
  const segments = Object.freeze([
    '{"t":"inbox.snapshot","fixture":',
    shared,
    "}",
  ]);
  delivery.offer(segments, true);
  const reconstructed = [];
  for (let seq = 1;; seq++) {
    const next = delivery.pull();
    assert(next);
    assert(new TextEncoder().encode(next.packet).length <= INBOX_PACKET_BYTES);
    const { data, inboxCredit, last } = JSON.parse(next.packet);
    assertEquals(inboxCredit, seq);
    reconstructed.push(data);
    delivery.applied(seq - 1);
    assertEquals(delivery.pull(), undefined);
    delivery.applied(seq);
    if (last) break;
  }
  assertEquals(reconstructed.join(""), segments.join(""));
  assertEquals(delivery.pull(), undefined);
  assertEquals(counts().watched, reconstructed.length);
  assertEquals(counts().retired, reconstructed.length);
});

Deno.test("legacy replay preserves the baseline and replaces a bounded overflowing suffix", () => {
  const { delivery, counts } = fixture(false);
  delivery.offer(["baseline"], true);
  delivery.offer(["obsolete"], false);
  delivery.offer(["X".repeat(4 * INBOX_PACKET_BYTES + 1)], false);
  assertEquals(delivery.pull(), { packet: "baseline", more: true });
  assertEquals(delivery.pull(), undefined);
  assertEquals(delivery.pull(), undefined);
  assertEquals(counts().recovery, 1);
  delivery.offer(["current"], true);
  delivery.offer(["new patch"], false);
  assertEquals(delivery.pull(), { packet: "current", more: true });
  assertEquals(delivery.pull(), { packet: "new patch", more: false });
  delivery.close();
  delivery.offer(["late"], true);
  assertEquals(delivery.pull(), undefined);
  assertEquals(counts().watched, 0);
});

Deno.test("needsRebaseline tracks suffix overflow until a fresh baseline lands", () => {
  const { delivery, counts } = fixture(false);
  assertEquals(delivery.needsRebaseline, false);
  delivery.offer(["baseline"], true);
  assertEquals(delivery.needsRebaseline, false);
  delivery.offer(["X".repeat(4 * INBOX_PACKET_BYTES + 1)], false);
  assertEquals(delivery.needsRebaseline, true);
  // Pulling drains the baseline and triggers rebaseline; needsRebaseline stays
  // true until a fresh baseline is offered.
  assertEquals(delivery.pull(), { packet: "baseline", more: true });
  assertEquals(delivery.pull(), undefined);
  assertEquals(counts().recovery, 1);
  assertEquals(delivery.needsRebaseline, true);
  // Non-baseline offers are dropped while needsRebaseline is true.
  delivery.offer(["dropped-patch"], false);
  assertEquals(delivery.needsRebaseline, true);
  // Offering a fresh baseline clears needsRebaseline atomically.
  delivery.offer(["fresh-baseline"], true);
  assertEquals(delivery.needsRebaseline, false);
  assertEquals(delivery.pull(), { packet: "fresh-baseline", more: false });
});
