// SPDX-License-Identifier: LGPL-3.0-only
import type {
  MessageFact,
  PartFact,
  TokenFact,
  TranscriptPartKey,
  TranscriptReport,
} from "@otk/contract";
import { type ItemEntry, itemEntry, liveOutputLimit, partID } from "./items.ts";
import { turnMessages, turnStatus, type TurnView } from "./messages.ts";
import { finite, list, object, type ObjectValue, text } from "./values.ts";

type Facts = Omit<TranscriptReport, "stream" | "session">;
export type Defer = (work: () => void) => () => void;

/** Command output is shown at most this often. */
const outputms = 250;
export function deferOutput(work: () => void): () => void {
  const timer = setTimeout(work, outputms);
  return () => clearTimeout(timer);
}

type PublishedPart = {
  kind: PartFact["kind"];
  /** The part without its streamed text. */
  part: string;
  source?: PartFact;
  text?: string;
  sealed?: boolean;
};
type Published = { header: string; parts: Map<string, PublishedPart> };

function streams(
  part: Pick<PartFact, "kind">,
): part is { kind: "text" | "reasoning" } {
  return part.kind === "text" || part.kind === "reasoning";
}

/** Codex may already know the text it is about to stream; the stream and the
 * completed item both repeat it, so an open item starts empty. */
export function openItem(value: unknown): unknown {
  const item = object(value);
  switch (item?.type) {
    case "agentMessage":
    case "plan":
      return { ...item, text: "" };
    case "reasoning":
      return { ...item, summary: [], content: [] };
    default:
      return value;
  }
}

/** Follows one running turn and reports what changed in its messages. */
export class LiveTurn {
  readonly #published = new Map<string, Published>();
  #cancelOutput?: () => void;

  constructor(
    readonly thread: string,
    readonly view: TurnView,
    private readonly emit: (facts: Facts) => void,
    private readonly defer: Defer = deferOutput,
  ) {}

  get running(): boolean {
    return this.view.status === "inProgress";
  }

  /** Still ahead of native history, which omits unfinished items. */
  get following(): boolean {
    return this.running ||
      (this.view.status === "completed" &&
        this.view.items.some((item) =>
          item.type === "commandExecution" && item.completedAt === undefined
        ));
  }

  /** The prompt whose reply is being written. */
  get prompt(): string | undefined {
    return this.#messages().findLast(({ role }) => role === "user")?.id;
  }

  get reply(): string | undefined {
    return this.#messages().findLast(({ role }) => role === "assistant")?.id;
  }

  itemStarted(value: unknown, startedAt?: number) {
    this.#item(openItem(value), startedAt);
  }

  itemCompleted(value: unknown, completedAt?: number) {
    const entry = this.#item(value, undefined, completedAt);
    if (entry) this.#seal(`${partID(this.view.id, entry.id)}`);
  }

  textDelta(item: string, delta: string) {
    const entry = this.#entry(item);
    if (!entry) return;
    entry.value.text = (text(entry.value.text) ?? "") + delta;
    this.#stream(partID(this.view.id, item), delta);
  }

  reasoningDelta(
    item: string,
    group: "summary" | "content",
    index: number,
    delta: string,
  ) {
    const entry = this.#entry(item);
    if (!entry || !Number.isSafeInteger(index) || index < 0) return;
    const bodies = [...list(entry.value[group])];
    while (bodies.length <= index) bodies.push("");
    bodies[index] = (text(bodies[index]) ?? "") + delta;
    entry.value[group] = bodies;
    this.#stream(partID(this.view.id, item, `${group}:${index}`), delta);
  }

  outputDelta(item: string, delta: string) {
    const entry = this.#entry(item);
    if (!entry || entry.completedAt !== undefined) return;
    const output = (entry.output ?? "") + delta;
    // One character over the limit still says that the start is missing.
    entry.output = output.length > 2 * liveOutputLimit
      ? output.slice(-liveOutputLimit - 1)
      : output;
    this.#cancelOutput ??= this.defer(() => {
      this.#cancelOutput = undefined;
      this.publish();
    });
  }

  /** Replace fields of an open item, such as a growing patch. */
  itemChanged(item: string, fields: ObjectValue) {
    const entry = this.#entry(item);
    if (!entry) return;
    entry.value = { ...entry.value, ...fields };
    this.publish();
  }

  tokens(tokens: TokenFact) {
    this.view.tokens = tokens;
  }

  finish(turn: ObjectValue | undefined, now: number) {
    const status = turnStatus(turn?.status);
    this.view.status = status === "inProgress" ? "interrupted" : status;
    this.view.completedAt = (finite(turn?.completedAt) ?? 0) * 1000 || now;
    this.view.error = text(object(turn?.error)?.message);
    this.#stopOutput();
    this.publish();
  }

  #stopOutput() {
    this.#cancelOutput?.();
    this.#cancelOutput = undefined;
  }

  #entry(id: string): ItemEntry | undefined {
    return this.view.items.find((item) => item.id === id);
  }

  #messages(): MessageFact[] {
    return turnMessages(this.thread, this.view);
  }

  #item(value: unknown, startedAt?: number, completedAt?: number) {
    const next = itemEntry(value);
    if (!next) return;
    const known = this.#entry(next.id);
    const entry: ItemEntry = known ?? next;
    entry.value = next.value;
    entry.startedAt = known?.startedAt ?? next.startedAt ?? startedAt;
    entry.completedAt = next.completedAt ?? completedAt;
    if (!known) this.view.items.push(entry);
    this.publish();
    return entry;
  }

  /** Report the difference between what was said and what is true now. */
  publish() {
    for (const message of this.#messages()) {
      const { parts, ...rest } = message;
      const header = JSON.stringify(rest);
      let known = this.#published.get(message.id);
      if (!known) {
        known = { header, parts: new Map() };
        this.#published.set(message.id, known);
        const whole = message.role !== "assistant";
        this.emit({
          upsert: {
            messages: [{
              ...structuredClone(message),
              // A terminal header must not precede the bodies it certifies.
              ...(!whole && {
                parts: [],
                terminal: undefined,
                time: { created: message.time.created },
              }),
            }],
          },
        });
        if (whole) {
          for (const part of parts) {
            known.parts.set(part.id, {
              kind: part.kind,
              part: JSON.stringify(part),
              text: part.text,
            });
          }
        } else if (message.terminal) known.header = "";
      }
      for (const part of parts) this.#part(message.id, known, part);
      if (known.header === header) continue;
      known.header = header;
      if (message.terminal) this.#sealMessage(message.id, known);
      this.emit({ upsert: { messages: [structuredClone(message)] } });
    }
  }

  /** Text usually grows in a known part; nothing else needs a look then. */
  #stream(part: string, delta: string) {
    for (const [message, { parts }] of this.#published) {
      const known = parts.get(part);
      if (!known || known.sealed) continue;
      const offset = known.text?.length ?? 0;
      known.text = (known.text ?? "") + delta;
      this.emit({ append: [{ message, part, offset, text: delta }] });
      return;
    }
    this.publish();
  }

  #part(message: string, { parts }: Published, part: PartFact) {
    const known = parts.get(part.id);
    if (known?.source === part) return;
    const { text: body = "", ...identity } = part;
    if (!streams(part)) {
      const value = JSON.stringify(part);
      parts.set(part.id, { kind: part.kind, part: value, source: part });
      if (known?.part === value) return;
      this.emit({
        upsert: { parts: [{ message, part: structuredClone(part) }] },
      });
      return;
    }
    const value = JSON.stringify(identity);
    if (!known) {
      this.emit({ upsert: { parts: [{ message, part: identity }] } });
    } else if (known.part !== value) {
      // Only the clock of a reasoning part changes after it was introduced.
      this.emit({
        upsert: { parts: [{ message, part: { ...part, text: known.text } }] },
      });
    }
    const shown = known?.text ?? "";
    const next: PublishedPart = {
      kind: part.kind,
      part: value,
      text: shown,
      sealed: known?.sealed,
    };
    parts.set(part.id, next);
    if (body === shown) return;
    if (next.sealed || !body.startsWith(shown)) {
      // The text differs from what was streamed: have it read again.
      next.text = body;
      this.emit({ repair: [{ message, part: part.id }] });
      return;
    }
    next.text = body;
    this.emit({
      append: [{
        message,
        part: part.id,
        offset: shown.length,
        text: body.slice(shown.length),
      }],
    });
  }

  /** The text parts of one finished item. */
  #seal(key: string) {
    for (const [message, known] of this.#published) {
      this.#sealMessage(
        message,
        known,
        (part) => part === key || part.startsWith(`${key}:`),
      );
    }
  }

  #sealMessage(
    message: string,
    { parts }: Published,
    includes: (part: string) => boolean = () => true,
  ) {
    const ended: TranscriptPartKey[] = [];
    const final: NonNullable<Facts["final"]> = [];
    for (const [id, part] of parts) {
      if (part.sealed || !streams(part) || !includes(id)) continue;
      part.sealed = true;
      const key = { message, part: id };
      ended.push(key);
      final.push({ key, kind: part.kind, text: part.text ?? "" });
    }
    if (ended.length) this.emit({ ended, final });
  }
}
