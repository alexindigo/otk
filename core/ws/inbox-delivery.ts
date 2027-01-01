// SPDX-License-Identifier: LGPL-3.0-only
import { INBOX_FRAGMENT_UNITS, INBOX_PACKET_BYTES } from "@otk/protocol";
import type { BulkDelivery } from "./outbox.ts";

/** Immutable JSON segments. The revision envelope and lease-specific rows can
 * differ by socket, while the publisher's shared snapshot segments are reused. */
export type InboxWire = readonly string[];
type Pending = {
  segments: InboxWire;
  segment: number;
  offset: number;
  units: number;
  sent?: () => void;
};

/** Per-socket cursor and bounded revision suffix, with one outstanding credit. */
export class InboxDelivery {
  #queue: Pending[] = [];
  #active?: Pending;
  #queuedUnits = 0;
  #recover = false;
  #requested = false;
  #nextCredit = 0;
  #waiting?: number;
  #cancelCredit?: () => void;
  #closed = false;
  credited = false;

  constructor(
    readonly ports: {
      wake(): void;
      rebaseline(): void;
      watchCredit(): () => void;
    },
  ) {}

  /** True while the suffix queue has overflowed and waits for a fresh baseline offer. */
  get needsRebaseline(): boolean {
    return this.#recover;
  }

  offer(segments: InboxWire, baseline: boolean, sent?: () => void): void {
    if (this.#closed) return;
    if (baseline) {
      // The fresh baseline covers the queued prefix, never a fragment
      // already handed to the socket on the previous cursor.
      this.#queue = [];
      this.#queuedUnits = 0;
      this.#recover = this.#requested = false;
    } else if (this.#recover) return;
    const units = segments.reduce(
      (length, segment) => length + segment.length,
      0,
    );
    if (!baseline && this.#queuedUnits + units > 4 * INBOX_PACKET_BYTES) {
      this.#queue = this.#queue.filter((item) => item.units === 0);
      this.#queuedUnits = 0;
      this.#recover = true;
    } else {
      this.#queue.push({
        segments,
        segment: 0,
        offset: 0,
        units: baseline ? 0 : units,
        sent,
      });
      if (!baseline) this.#queuedUnits += units;
    }
    this.ports.wake();
  }

  applied(credit: number): void {
    if (this.#closed || this.#waiting !== credit) return;
    this.#waiting = undefined;
    this.#cancelCredit?.();
    this.#cancelCredit = undefined;
    this.ports.wake();
  }

  pull(): BulkDelivery | undefined {
    if (this.#closed || this.#waiting !== undefined) return;
    if (!this.#active) {
      this.#active = this.#queue.shift();
      if (this.#active) this.#queuedUnits -= this.#active.units;
      else if (this.#recover && !this.#requested) {
        this.#requested = true;
        this.ports.rebaseline();
      }
    }
    const next = this.#active;
    if (!next) return;
    if (!this.credited) {
      // Legacy clients know only the original Inbox envelopes. Each is
      // admitted after the socket's bufferedAmount gate, one per turn.
      this.#active = undefined;
      return {
        packet: next.segments.join(""),
        more: this.#more(),
        ...(next.sent ? { sent: next.sent } : {}),
      };
    }
    const data = inboxFragment(next);
    const last = next.segment === next.segments.length;
    if (last) this.#active = undefined;
    const inboxCredit = this.#waiting = ++this.#nextCredit;
    this.#cancelCredit = this.ports.watchCredit();
    return {
      packet: JSON.stringify({ t: "inbox.fragment", data, last, inboxCredit }),
      more: false,
    };
  }

  #more(): boolean {
    return this.#queue.length > 0 || this.#recover && !this.#requested;
  }

  close(): void {
    this.#closed = true;
    this.#cancelCredit?.();
    this.#cancelCredit = undefined;
    this.#waiting = undefined;
    this.#active = undefined;
    this.#queue = [];
  }
}

function inboxFragment(next: Pending): string {
  let data = "";
  while (
    data.length < INBOX_FRAGMENT_UNITS && next.segment < next.segments.length
  ) {
    const segment = next.segments[next.segment];
    const end = Math.min(
      next.offset + INBOX_FRAGMENT_UNITS - data.length,
      segment.length,
    );
    data += segment.slice(next.offset, end);
    if (end === segment.length) {
      next.segment++;
      next.offset = 0;
    } else next.offset = end;
  }
  // Do not leave trailing empty segments to produce an empty final packet.
  while (
    next.segment < next.segments.length && !next.segments[next.segment].length
  ) next.segment++;
  return data;
}
