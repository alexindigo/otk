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
    return previous === undefined ? source === "stream" && value !== "" : true;
  }

  release(session?: SessionID): void {
    if (session === undefined) this.#current.clear();
    else this.#current.delete(session);
  }
}
