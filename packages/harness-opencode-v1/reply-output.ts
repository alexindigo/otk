// SPDX-License-Identifier: LGPL-3.0-only

interface Output {
  observed?: number;
  ends: Map<string, number>;
}

/** Scalar timing owned by the native reply stream, not transcript publication. */
export class ReplyOutput {
  #sessions = new Map<string, Map<string, Output>>();

  open(session: string, message: string): void {
    let replies = this.#sessions.get(session);
    if (!replies) this.#sessions.set(session, replies = new Map());
    if (!replies.has(message)) replies.set(message, { ends: new Map() });
  }

  observe(
    session: string,
    message: string,
    part: string,
    observed: number,
    end: number | undefined,
  ): void {
    const output = this.#sessions.get(session)?.get(message);
    if (!output) return;
    output.observed = observed;
    if (end !== undefined) output.ends.set(part, end);
  }

  time(session: string, message: string): number | undefined {
    return this.#sessions.get(session)?.get(message)?.observed;
  }

  end(session: string, message: string): number | undefined {
    let end: number | undefined;
    for (
      const at of this.#sessions.get(session)?.get(message)?.ends.values() ?? []
    ) {
      end = Math.max(end ?? 0, at);
    }
    return end;
  }

  release(session?: string, message?: string, part?: string): void {
    if (session === undefined) this.#sessions.clear();
    else if (message === undefined) this.#sessions.delete(session);
    else {
      const replies = this.#sessions.get(session);
      if (part === undefined) replies?.delete(message);
      else replies?.get(message)?.ends.delete(part);
      if (!replies?.size) this.#sessions.delete(session);
    }
  }
}
