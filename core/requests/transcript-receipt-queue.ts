// SPDX-License-Identifier: LGPL-3.0-only

interface Receipt {
  sessionID: string;
  intentReady: boolean;
  fingerprintReady: boolean;
  turn: PromiseWithResolvers<boolean>;
}

export interface TranscriptReceiptTicket {
  /** False if withdrawn before taking a receipt turn. */
  turn: Promise<boolean>;
  fingerprintReady(): void;
  release(): void;
}

interface ReceiptQueueOptions {
  selected(): string | undefined;
  signal: AbortSignal;
  holdBackground(active: () => boolean): () => void;
  wake(): void;
}

/** One socket's receipt writes, not its read scheduler or intent fence. */
export class TranscriptReceiptQueue {
  #pending = new Set<Receipt>();
  #sessions = new Map<string, Set<Receipt>>();
  #currentTurn?: Receipt;
  #lowerTurn?: Receipt;
  #releaseHold?: () => void;

  constructor(readonly options: ReceiptQueueOptions) {}

  register(
    sessionID: string,
    predecessor?: Promise<void>,
  ): TranscriptReceiptTicket {
    const receipt: Receipt = {
      sessionID,
      intentReady: predecessor === undefined,
      fingerprintReady: false,
      turn: Promise.withResolvers<boolean>(),
    };
    if (this.options.signal.aborted) receipt.turn.resolve(false);
    else {
      const session = this.#sessions.get(sessionID) ?? new Set<Receipt>();
      this.#sessions.set(sessionID, session);
      session.add(receipt);
      this.#pending.add(receipt);
      if (!this.#releaseHold) {
        this.#releaseHold = this.options.holdBackground(this.#holdsBackground);
        this.options.signal.addEventListener("abort", this.#abort, {
          once: true,
        });
      }
      // An exact-intent predecessor may itself need the lower turn. Do not
      // raise this ticket's priority until that independent fence has cleared.
      void predecessor?.then(() => {
        if (!this.#pending.has(receipt)) return;
        receipt.intentReady = true;
        this.pump();
      });
    }
    return {
      turn: receipt.turn.promise,
      fingerprintReady: () => {
        if (!this.#pending.has(receipt)) return;
        receipt.fingerprintReady = true;
        this.pump();
      },
      release: () => this.#release(receipt),
    };
  }

  #firstSelected(sessionID: string | undefined): Receipt | undefined {
    return sessionID === undefined
      ? undefined
      : this.#sessions.get(sessionID)?.values().next().value;
  }

  #writing(sessionID: string | undefined): boolean {
    return sessionID !== undefined &&
      (this.#currentTurn?.sessionID === sessionID ||
        this.#lowerTurn?.sessionID === sessionID);
  }

  #holdsBackground = (): boolean => {
    if (this.options.signal.aborted) return false;
    const selected = this.options.selected();
    return this.#writing(selected) ||
      !!this.#firstSelected(selected)?.intentReady;
  };

  /** Re-rank only ungranted turns from the live selection. */
  pump(): void {
    if (this.options.signal.aborted) return;
    const selected = this.options.selected();
    const head = this.#firstSelected(selected);
    if (head?.intentReady) {
      if (
        !this.#currentTurn && head.fingerprintReady && !this.#writing(selected)
      ) {
        this.#currentTurn = head;
        this.#grant(head);
      }
      return;
    }
    if (this.#lowerTurn || this.#writing(selected)) return;
    const first = this.#pending.values().next().value;
    if (
      first?.intentReady && first.fingerprintReady &&
      !this.#writing(first.sessionID)
    ) {
      this.#lowerTurn = first;
      this.#grant(first);
    }
  }

  #grant(receipt: Receipt): void {
    this.#removePending(receipt);
    receipt.turn.resolve(true);
  }

  #removePending(receipt: Receipt): void {
    this.#pending.delete(receipt);
    const session = this.#sessions.get(receipt.sessionID)!;
    session.delete(receipt);
    if (!session.size) this.#sessions.delete(receipt.sessionID);
  }

  #release(receipt: Receipt): void {
    const held = this.#holdsBackground();
    if (this.#currentTurn === receipt) this.#currentTurn = undefined;
    else if (this.#lowerTurn === receipt) this.#lowerTurn = undefined;
    else if (this.#pending.has(receipt)) {
      this.#removePending(receipt);
      receipt.turn.resolve(false);
    } else return;
    if (this.#pending.size || this.#currentTurn || this.#lowerTurn) {
      if (held && !this.#holdsBackground()) this.options.wake();
      this.pump();
    } else this.#clearHold();
  }

  #abort = (): void => {
    for (const receipt of this.#pending) receipt.turn.resolve(false);
    this.#pending.clear();
    this.#sessions.clear();
    // A receipt write already granted retains its turn until its owner joins it.
    if (!this.#currentTurn && !this.#lowerTurn) this.#clearHold();
  };

  #clearHold(): void {
    this.#releaseHold?.();
    this.#releaseHold = undefined;
    this.options.signal.removeEventListener("abort", this.#abort);
  }
}
