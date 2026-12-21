// SPDX-License-Identifier: LGPL-3.0-only

type NativeEvent = {
  type: string;
  properties?: {
    info?: {
      id?: string;
      sessionID?: string;
      role?: string;
      time?: { completed?: number };
    };
    part?: { sessionID?: string; messageID?: string };
    sessionID?: string;
    messageID?: string;
  };
};

export type V1AssistantClockStream = {
  signal: AbortSignal;
  enqueue: (wire: string) => void;
};

function onAbort(signal: AbortSignal, notify: () => void): void {
  if (signal.aborted) notify();
  else signal.addEventListener("abort", notify, { once: true });
}

/** One native V1 assistant clock, owned by one transport-enrichment hold. */
export class V1AssistantClockHold {
  #released = new AbortController();
  #terminal?: {
    messageID: string;
    path: string;
    wire: string;
    stream: V1AssistantClockStream;
  };
  #withheld: { wire: string; stream: V1AssistantClockStream }[] = [];
  #reads = 0;
  #clockAborts = 0;
  #firstParked?: AbortSignal;
  #firstAbort = Promise.withResolvers<void>();
  #secondParked = Promise.withResolvers<AbortSignal>();
  #replayed = false;

  constructor(readonly sessionID: string) {}

  withholdFrame(
    event: NativeEvent,
    wire: string,
    stream: V1AssistantClockStream,
  ): boolean {
    if (this.#released.signal.aborted || stream.signal.aborted) return false;
    const { type, properties: p } = event;
    if (
      type !== "message.updated" && type !== "message.removed" &&
      !type?.startsWith("message.part.")
    ) return false;
    const info = type === "message.updated" ? p?.info : undefined;
    const sessionID = info?.sessionID ?? p?.part?.sessionID ?? p?.sessionID;
    const messageID = info?.id ?? p?.part?.messageID ?? p?.messageID;
    if (sessionID !== this.sessionID || typeof messageID !== "string") {
      return false;
    }
    if (this.#terminal?.messageID === messageID) {
      this.#withheld.push({ wire, stream });
      return true;
    }
    if (
      !this.#terminal && info?.role === "assistant" &&
      typeof info.time?.completed === "number"
    ) {
      this.#terminal = {
        messageID,
        path: `/session/${encodeURIComponent(sessionID)}/message/${
          encodeURIComponent(messageID)
        }`,
        wire,
        stream,
      };
    }
    return false; // Always forward the selected header on its first arrival.
  }

  parkPoint(
    method: string,
    path: string,
    signal: AbortSignal,
    forward: () => Promise<Response>,
  ): Promise<Response> | undefined {
    if (
      this.#released.signal.aborted || method !== "GET" ||
      path !== this.#terminal?.path
    ) return;
    return this.#park(++this.#reads, signal, forward);
  }

  async #park(
    read: number,
    signal: AbortSignal,
    forward: () => Promise<Response>,
  ): Promise<Response> {
    const released = this.#released.signal;
    const aborted = () => {
      if (!released.aborted) this.#clockAborts++;
      if (read === 1) this.#firstAbort.resolve();
    };
    onAbort(signal, aborted);
    try {
      const response = await forward();
      if (!response.ok || !response.body) return response;
      if (!signal.aborted && !released.aborted) {
        if (read === 1) this.#firstParked = signal;
        if (read === 2) this.#secondParked.resolve(signal);
        const done = AbortSignal.any([signal, released]);
        await new Promise<void>((resolve) => onAbort(done, resolve));
      }
      if (!signal.aborted) return response;
      // The downstream HTTP request is gone. Dispose of its native body.
      await response.body.cancel().catch(() => {});
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      signal.removeEventListener("abort", aborted);
    }
    return new Response(null, { status: 503 });
  }

  async replay(sessionID: string, signal: AbortSignal): Promise<void> {
    if (sessionID !== this.sessionID || this.#released.signal.aborted) {
      throw new Error("Assistant clock replay requires the held session");
    }
    if (this.#replayed) throw new Error("Assistant clock already replayed");
    const terminal = this.#terminal;
    if (
      !terminal || this.#firstParked?.aborted !== false || this.#reads !== 1
    ) {
      throw new Error("First assistant clock request is not parked alone");
    }
    const canceled = AbortSignal.any([
      signal,
      this.#released.signal,
      terminal.stream.signal,
    ]);
    canceled.throwIfAborted();
    const stopped = Promise.withResolvers<undefined>();
    const cancel = () => stopped.resolve(undefined);
    canceled.addEventListener("abort", cancel, { once: true });
    try {
      this.#replayed = true;
      terminal.stream.enqueue(terminal.wire);
      // Arrival order on the two HTTP connections is not assumed. Observe
      // both the abort of the original request and a real replacement parked.
      const witnesses = await Promise.race([
        Promise.all([this.#firstAbort.promise, this.#secondParked.promise]),
        stopped.promise,
      ]);
      canceled.throwIfAborted();
      witnesses?.[1].throwIfAborted();
    } finally {
      canceled.removeEventListener("abort", cancel);
    }
  }

  observe(): { entered: boolean; reads: number; clockAborts: number } {
    return {
      entered: this.#firstParked !== undefined,
      reads: this.#reads,
      clockAborts: this.#clockAborts,
    };
  }

  release(): void {
    if (this.#released.signal.aborted) return;
    this.#released.abort();
    this.#terminal = undefined;
    for (const { wire, stream } of this.#withheld.splice(0)) {
      if (stream.signal.aborted) continue;
      try {
        stream.enqueue(wire);
      } catch (error) {
        // A canceled TransformStream can close before HTTP observes the abort.
        if (!(error instanceof TypeError)) throw error;
      }
    }
  }
}
