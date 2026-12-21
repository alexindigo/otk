// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ClockedContent,
  ContentClock,
  ContentOp,
  Message,
  MessagePage,
  NativeSource,
  Part,
  StreamStamp,
  TranscriptInvalidation,
} from "@otk/protocol";
import type { ContentReplay } from "./content-replay.ts";

export type StreamingTextPart = Extract<Part, { kind: "text" | "reasoning" }>;
/** Metadata only. The transcript producer projects raw source into blocks. */
export type TextPartIdentity =
  | Omit<Extract<Part, { kind: "text" }>, "blocks" | "stream">
  | Omit<Extract<Part, { kind: "reasoning" }>, "blocks" | "stream">;
export type TranscriptObservation = Exclude<ContentOp, { op: "part.blocks" }>;
export interface TextCheckpoint {
  text: string;
  source?: NativeSource;
}
type Retained = (sessionID: string, messageID: string, partID: string) => void;

/** Internal harness-neutral ingress, before the browser publication clock. */
export interface TranscriptIngress {
  readonly replay: Pick<
    ContentReplay,
    | "clock"
    | "version"
    | "revisions"
    | "capture"
    | "since"
    | "delivery"
    | "retainWitness"
    | "observeWitness"
    | "retireView"
  >;
  bind(
    emit: (id: string, op: ContentOp, clock?: ContentClock) => void,
    decoratePart?: (part: Part, messageID: string) => Part,
  ): void;
  /** `durable: false` publishes live only; a later lifecycle op retains. */
  publish(id: string, op: TranscriptObservation, durable?: boolean): void;
  /** Apply a delivered native mutation to already held rows without fanout. */
  retain(id: string, op: TranscriptObservation): void;
  open(
    id: string,
    messageID: string,
    part: TextPartIdentity,
    text: string,
  ): StreamingTextPart;
  append(id: string, messageID: string, partID: string, delta: string): boolean;
  partEnded(
    id: string,
    messageID: string,
    part: TextPartIdentity,
    text: string,
  ): StreamingTextPart;
  replyOpened(id: string, messageID: string): void;
  replyEnded(id: string, messageID: string): void;
  sessionEnded(
    id: string,
    state: "idle" | "error" | "aborted" | "deleted",
  ): void;
  partRemoved(id: string, messageID: string, partID: string): void;
  discardText(id: string, messageID: string, partID: string): void;
  replyRemoved(id: string, messageID: string): void;

  /** A native read is replacement authority, not permission to append. */
  observePart(
    id: string,
    messageID: string,
    part: TextPartIdentity,
    checkpoint: () => TextCheckpoint,
    ended?: boolean,
  ): StreamingTextPart;
  /** An acquired point exposes all its text but remains replacement-only. */
  replaceFullPoint(
    id: string,
    messageID: string,
    part: TextPartIdentity,
    checkpoint: TextCheckpoint,
    releaseTail?: boolean,
  ): StreamingTextPart;
  part(
    id: string,
    messageID: string,
    partID: string,
  ): StreamingTextPart | undefined;
  source(
    partID: string,
    id: string,
    messageID: string,
    checkpoint?: string,
  ): string | undefined;
  overlay(message: Message): Message;
  replacement(id: string, sourceLength?: number): StreamStamp;
  checkpoint(id: string, recovering?: Retained): void;
  pageCatchup(
    events: readonly ClockedContent[],
    recovering: MessagePage["recovering"],
  ): ClockedContent[];

  observeOutput(
    id: string,
    messageID: string,
    now?: number,
    end?: number,
    partID?: string,
  ): void;
  outputTime(messageID: string): number | undefined;
  outputEnd(messageID: string): number | undefined;
  subscribed(id: string): boolean;
  subscriptions(id: string, count: number): void;
  ownerLost(): void;
  disconnect(): void;
  rebind(retained: Retained): void;
  resetClock(id?: string): void;
  invalidate(id?: string): TranscriptInvalidation;
  release(id?: string): void;
  stop(): void;
}
