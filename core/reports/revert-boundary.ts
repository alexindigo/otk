// SPDX-License-Identifier: LGPL-3.0-only
import type { RevertFact, SessionID } from "@otk/contract";

/** Track the last observed boundary, not a second owner of transcript bodies. */
export class ReportedRevertBoundary {
  readonly #current = new Map<SessionID, string>();

  observe(
    session: SessionID,
    revert: RevertFact | undefined,
    source: "pull" | "stream",
    held: boolean,
  ): boolean {
    if (source === "pull" && held) return false;
    const value = revert === undefined ? "" : JSON.stringify(revert);
    const previous = this.#current.get(session);
    if (value === previous) return false;
    this.#current.set(session, value);
    // A first pull is the baseline. A first stream observation is a native
    // transition (stage or clear), so it always starts a new authority cut.
    return previous === undefined ? source === "stream" : true;
  }

  /** A streamed tail cut at a boundary is a native stage. Record it without a
   * fact body, so the next clear or different stage is a transition. */
  staged(session: SessionID, boundaryID: string): void {
    this.#current.set(session, JSON.stringify({ staged: boundaryID }));
  }

  release(session?: SessionID): void {
    if (session === undefined) this.#current.clear();
    else this.#current.delete(session);
  }
}
