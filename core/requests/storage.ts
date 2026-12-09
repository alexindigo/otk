// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ReceiptKey,
  RequestRecord,
  Requests,
  StoreWrite,
} from "@otk/store";
import { storageProblem } from "@otk/store";
import type { RequestRepository } from "./coordinator.ts";
import type { DurableRequestRepository } from "./durable-repository.ts";
import { VolatileRequests } from "./volatile.ts";

export function volatileReceipt(
  execution: RequestRecord["execution"],
): boolean {
  return execution === "read" || execution === "lease";
}

type RequestReads = Pick<
  Requests,
  "get" | "windowInfo" | "activeCount" | "inFlight"
>;

/** Issued windows and reloadable receipts live only in this serving isolate. */
class ReceiptViews<R extends RequestReads> {
  readonly reads = new VolatileRequests(0);
  constructor(readonly durable: R) {}
  window(now: number, duration: number) {
    return this.reads.window(now, duration);
  }
  windowInfo(id: string) {
    return this.reads.windowInfo(id) ?? this.durable.windowInfo(id);
  }
  get(key: ReceiptKey) {
    const known = this.reads.get(key);
    if (known) return known;
    const old = this.durable.get(key);
    if (old && volatileReceipt(old.execution)) {
      this.reads.retain(old, this.durable.windowInfo(old.window_id));
    }
    return old;
  }
  admitRead(record: RequestRecord) {
    // After restart a mutation's durable window still authorizes reads.
    const window = this.windowInfo(record.window_id);
    if (window) this.reads.retainWindow(window);
    return this.reads.admit(record);
  }
  activeCount(principal: string) {
    return this.reads.activeCount(principal) +
      this.durable.activeCount(principal, true);
  }
  inFlight(after: ReceiptKey | undefined, limit: number) {
    return this.durable.inFlight(after, limit).map((record) =>
      this.get(record)!
    );
  }
}

/** Direct composition only: callback completion can share this writer's tx. */
export class StorageRequests extends ReceiptViews<Requests>
  implements RequestRepository {
  admit(record: RequestRecord, tx?: StoreWrite) {
    if (volatileReceipt(record.execution)) return this.admitRead(record);
    // Storage owns window/receipt atomicity; the coordinator knows no SQL schema.
    return this.durable.admit(
      record,
      tx,
      this.reads.windowInfo(record.window_id),
    );
  }
  transition(
    key: ReceiptKey,
    seq: number,
    patch: Partial<RequestRecord>,
    tx?: StoreWrite,
  ) {
    return this.reads.get(key)
      ? this.reads.transition(key, seq, patch)
      : this.durable.transition(key, seq, patch, tx);
  }
  sweep(now: number, limit: number): number {
    const removed = this.reads.sweep(now, limit);
    try {
      return removed + this.durable.sweep(now, limit);
    } catch (error) {
      if (!storageProblem(error)) throw error;
      return removed;
    }
  }
}

/** Worker composition: no write connection or callback scope on the main isolate. */
export class DurableStorageRequests
  extends ReceiptViews<DurableRequestRepository> {
  admit(record: RequestRecord) {
    return volatileReceipt(record.execution)
      ? this.admitRead(record)
      : this.durable.admit(record, this.reads.windowInfo(record.window_id));
  }

  async sweep(now: number, limit: number): Promise<number> {
    const removed = this.reads.sweep(now, limit);
    try {
      return removed + await this.durable.sweep(now, limit);
    } catch (error) {
      if (!storageProblem(error)) throw error;
      return removed;
    }
  }
}
