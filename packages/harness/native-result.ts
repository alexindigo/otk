// SPDX-License-Identifier: LGPL-3.0-only
import { OperationFailure, type SessionMetadata } from "@otk/protocol";
import type { NativeIndexWitness, SessionIndexView } from "./index.ts";
import type { HarnessSink } from "./types.ts";

/** Captured before acquisition. A positive native result can outlive its right
 * to publish, but no live index mutation can bypass the acknowledgement. */
export class NativeResultHandoff {
  constructor(
    readonly index: SessionIndexView,
    readonly sink: HarnessSink | undefined,
    readonly current: () => boolean,
    readonly wait: <T>(value: Promise<T>) => Promise<T> = (value) => value,
  ) {}

  requireCurrent(): void {
    if (!this.current()) {
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        undefined,
      );
    }
  }

  async admit(witness: NativeIndexWitness): Promise<boolean> {
    if (!this.current()) return false;
    const ack = this.index.admitLive?.(witness, this.current) ?? true;
    return (typeof ack === "boolean" ? ack : await this.wait(ack)) &&
      this.current();
  }

  admitMetadata(row: SessionMetadata): Promise<boolean> {
    return this.admit({
      id: row.id,
      parentID: row.parentID,
      terminal: row.activity?.terminal,
      directory: row.directory,
    });
  }

  async publish(row: SessionMetadata, apply: () => void): Promise<boolean> {
    if (!await this.admitMetadata(row) || !this.current()) return false;
    apply();
    return true;
  }

  /** A scalar fill has no authority to replace another publisher's row. */
  async fillMetadata(
    row: SessionMetadata,
    publish?: (
      entry: SessionMetadata,
      current: () => boolean,
    ) => void | Promise<void>,
  ): Promise<boolean> {
    if (!this.current()) return false;
    if (this.index.getMetadata(row.id)) return true;
    const admitted = await this.admitMetadata(row);
    if (!this.current()) return false;
    // Ownership acknowledgement may have let a live row or tombstone overtake
    // this result. The same guard covers deferred installation by the sink.
    if (this.index.getMetadata(row.id)) return true;
    if (!admitted) return false;
    const vacant = () => this.current() && !this.index.getMetadata(row.id);
    if (publish) {
      const acknowledged = publish(row, vacant);
      if (acknowledged) await this.wait(acknowledged);
    } else {
      this.sink?.indexUpsert(row, vacant);
      await this.joinPublication();
    }
    return this.current();
  }

  async joinPublication(): Promise<void> {
    if (!this.current()) return;
    const retained = this.sink?.joinPublication?.(this.current);
    if (retained) await this.wait(retained);
  }
}
