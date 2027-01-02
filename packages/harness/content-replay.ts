// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ClockedContent,
  compareTranscriptVersion,
  type ContentClock,
  ContentDeliveryDiagnostics,
  type ContentOp,
  isAttentionOp,
  type MessagePolicy,
  type TranscriptDelta,
  type TranscriptInvalidation,
  type TranscriptPosition,
  type TranscriptVersion,
} from "@otk/protocol";
import { TranscriptCaptureRace } from "./transcript-read.ts";
interface Capture {
  events: ClockedContent[];
  bytes: number;
  error?: string;
}
interface Session {
  clock: ContentClock;
  captures: Set<Capture>;
  revisions: Map<string, number>;
  revision: number;
  unknownRevision: number;
  witnessIDs: Map<string, number>;
  witnesses: Set<AbortController>;
  recent: { frame: ClockedContent; bytes: number }[];
  bytes: number;
}

export interface ArchiveWitness {
  readonly signal: AbortSignal;
  matches(epoch: string, revisions: Readonly<Record<string, number>>): boolean;
  release(): void;
}
/** Bounded event-aligned capture and reconnect suffix, never a native reader. */
export class ContentReplay {
  readonly delivery: ContentDeliveryDiagnostics =
    new ContentDeliveryDiagnostics("native");
  #sessions = new Map<string, Session>();
  #subscribed = new Set<string>();
  #generation = 0;
  #revisions = new Map<string, number>();
  constructor(
    readonly options: Pick<MessagePolicy, "replayops" | "replaybytes"> & {
      nonce(): string;
      emit(session: string, event: ContentOp, clock?: ContentClock): void;
    },
  ) {}
  #session(id: string): Session {
    let session = this.#sessions.get(id);
    if (!session) {
      session = {
        clock: { epoch: this.options.nonce(), seq: 0 },
        captures: new Set(),
        revisions: new Map(),
        revision: 0,
        unknownRevision: 0,
        witnessIDs: new Map(),
        witnesses: new Set(),
        recent: [],
        bytes: 0,
      };
      this.#sessions.set(id, session);
    }
    return session;
  }
  clock(id: string): ContentClock {
    return { ...this.#session(id).clock };
  }
  /** Scalar body witnesses share the publication clock's lifetime, not a cache. */
  revisions(id: string, messageIDs: readonly string[]): Record<string, number> {
    const session = this.#session(id);
    return Object.fromEntries(
      messageIDs.map((
        messageID,
      ) => [
        messageID,
        session.revisions.get(messageID) ?? session.unknownRevision,
      ]),
    );
  }
  /** Record a native mutation of a leased ID without browser fanout. */
  observeWitness(id: string, messageID: string): void {
    const session = this.#sessions.get(id);
    if (session?.witnessIDs.has(messageID)) {
      this.#revise(session, messageID);
    }
  }
  #revise(session: Session, messageID: string): void {
    session.revision = Math.max(session.revision + 1, session.clock.seq);
    session.revisions.set(messageID, session.revision);
  }
  retainWitness(
    id: string,
    messageIDs: readonly string[],
  ): Omit<ArchiveWitness, "release"> & { release(): boolean } {
    const session = this.#session(id), controller = new AbortController();
    const keys = new Set(messageIDs);
    session.witnesses.add(controller);
    for (const key of keys) {
      if (!session.revisions.has(key)) {
        session.revisions.set(key, session.unknownRevision);
      }
      session.witnessIDs.set(key, (session.witnessIDs.get(key) ?? 0) + 1);
    }
    return {
      signal: controller.signal,
      matches: (epoch: string, revisions: Readonly<Record<string, number>>) =>
        session.witnesses.has(controller) && session.clock.epoch === epoch &&
        this.#matchesRevisions(keys, session, revisions),
      release: () => {
        if (!session.witnesses.delete(controller)) return false;
        for (const key of keys) {
          const count = session.witnessIDs.get(key)!;
          if (count === 1) {
            session.witnessIDs.delete(key);
            if (!this.#subscribed.has(id)) this.#forgetRevision(session, key);
          } else session.witnessIDs.set(key, count - 1);
        }
        return !session.witnesses.size;
      },
    };
  }
  #matchesRevisions(
    keys: ReadonlySet<string>,
    session: Session,
    revisions: Readonly<Record<string, number>>,
  ): boolean {
    for (const key of keys) {
      if (
        !Number.isSafeInteger(revisions[key]) ||
        session.revisions.get(key) !== revisions[key]
      ) return false;
    }
    return true;
  }
  #forgetRevision(session: Session, key: string): void {
    if (session.revisions.delete(key)) {
      // A discarded scalar must not read as a previously witnessed revision.
      session.unknownRevision = ++session.revision;
    }
  }
  /** Preserve only the leased scalar evidence across loss of the view. The
   * gap deliberately makes the old browser position ineligible for replay. */
  retireView(id: string): boolean {
    const session = this.#sessions.get(id);
    if (!session?.witnesses.size) {
      this.reset(id);
      return false;
    }
    this.#retireCaptures(session);
    session.recent = [];
    session.bytes = 0;
    session.clock = { ...session.clock, seq: session.clock.seq + 1 };
    session.unknownRevision = ++session.revision;
    for (const key of session.revisions.keys()) {
      if (!session.witnessIDs.has(key)) session.revisions.delete(key);
    }
    return true;
  }
  disconnectWitnesses(): void {
    for (const [id, session] of this.#sessions) {
      if (!session.witnesses.size) continue;
      if (!this.#subscribed.has(id)) this.reset(id);
      else this.#retireWitnesses(session);
    }
  }
  version(id: string): TranscriptVersion {
    return {
      generation: this.#generation,
      revision: this.#revisions.get(id) ?? 0,
    };
  }
  subscribed(id: string, enabled: boolean): void {
    if (enabled) this.#subscribed.add(id);
    else {
      this.#subscribed.delete(id);
      const session = this.#sessions.get(id);
      if (session) {
        session.recent = [];
        session.bytes = 0;
      }
    }
  }
  clearSubscriptions(): void {
    this.#subscribed.clear();
  }
  since(id: string, from: TranscriptPosition): TranscriptDelta | undefined {
    const session = this.#sessions.get(id);
    if (
      !session || !this.#subscribed.has(id) ||
      compareTranscriptVersion(from.version, this.version(id)) !== 0 ||
      from.clock.epoch !== session.clock.epoch ||
      from.clock.seq > session.clock.seq ||
      from.clock.seq <
        (session.recent[0]?.frame.clock.seq ?? session.clock.seq + 1) - 1
    ) return;
    const events = session.recent.flatMap(({ frame }) =>
      frame.clock.seq > from.clock.seq ? [frame] : []
    );
    if (events.some(({ event }) => event.op === "stream.reconcile")) return;
    return { from, clock: { ...session.clock }, events };
  }
  invalidate(sessionID?: string): TranscriptInvalidation {
    if (sessionID === undefined) {
      this.#generation++;
      this.#revisions.clear();
    } else {this.#revisions.set(
        sessionID,
        (this.#revisions.get(sessionID) ?? 0) + 1,
      );}
    this.reset(sessionID);
    return {
      version: this.version(sessionID ?? ""),
      ...(sessionID === undefined ? {} : { sessionID }),
    };
  }
  publish(id: string, event: ContentOp): ContentClock {
    if (isAttentionOp(event)) {
      this.options.emit(id, event);
      return this.clock(id);
    }
    const session = this.#session(id);
    const clock = session.clock = {
      epoch: session.clock.epoch,
      seq: session.clock.seq + 1,
    };
    const frame = { clock, event };
    const messageID = event.op === "message.upsert"
      ? event.message.id
      : "messageID" in event
      ? event.messageID
      : undefined;
    if (
      messageID !== undefined &&
      (!session.witnesses.size || this.#subscribed.has(id) ||
        session.witnessIDs.has(messageID))
    ) {
      this.#revise(session, messageID);
    }
    if (session.captures.size || this.#subscribed.has(id)) {
      const bytes = new TextEncoder().encode(JSON.stringify(frame)).byteLength;
      if (this.#subscribed.has(id)) {
        session.recent.push({ frame, bytes });
        session.bytes += bytes;
        while (
          session.recent.length > this.options.replayops ||
          session.bytes > this.options.replaybytes
        ) session.bytes -= session.recent.shift()!.bytes;
      }
      for (const capture of session.captures) {
        if (
          capture.events.length >= this.options.replayops ||
          capture.bytes + bytes > this.options.replaybytes
        ) {
          capture.error = "capture-overflow";
          capture.events = [];
          capture.bytes = 0;
          session.captures.delete(capture);
        } else {
          capture.events.push(frame);
          capture.bytes += bytes;
        }
      }
    }
    this.delivery.record({
      sessionID: id,
      operation: event.op,
      clock,
      state: "emitted",
      ...(event.op === "message.upsert" ? { messageID: event.message.id } : {}),
    });
    this.options.emit(id, event, clock);
    return { ...clock };
  }
  capture(id: string): {
    readonly from: ContentClock;
    seal(): { clock: ContentClock; events: ClockedContent[] };
    release(): void;
  } {
    const session = this.#session(id), from = { ...session.clock };
    const capture: Capture = { events: [], bytes: 0 };
    session.captures.add(capture);
    let released = false;
    return {
      from,
      seal: () => {
        if (capture.error) throw new TranscriptCaptureRace(capture.error);
        if (released || this.#sessions.get(id) !== session) {
          throw new TranscriptCaptureRace("capture-stale");
        }
        const events = capture.events;
        session.captures.delete(capture);
        capture.events = [];
        capture.bytes = 0;
        released = true;
        return { clock: { ...session.clock }, events };
      },
      release: () => {
        released = true;
        session.captures.delete(capture);
        capture.events = [];
        capture.bytes = 0;
      },
    };
  }
  reset(id?: string): void {
    if (id !== undefined) {
      const session = this.#sessions.get(id);
      if (session) this.#resetSession(id, session);
      return;
    }
    for (const [key, session] of this.#sessions) {
      this.#resetSession(key, session);
    }
  }
  #resetSession(id: string, session: Session): void {
    this.#sessions.delete(id);
    this.#retireCaptures(session);
    this.#retireWitnesses(session);
  }
  #retireCaptures(session: Session): void {
    for (const capture of session.captures) {
      capture.error = "capture-stale";
      capture.events = [];
      capture.bytes = 0;
    }
    session.captures.clear();
  }
  #retireWitnesses(session: Session): void {
    const retired = [...session.witnesses];
    session.witnesses.clear();
    session.witnessIDs.clear();
    for (const controller of retired) controller.abort();
  }
  release(id: string): void {
    this.reset(id);
  }
}
