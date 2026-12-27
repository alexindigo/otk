// SPDX-License-Identifier: LGPL-3.0-only
import type { FailureTarget, Message, Part, ToolCall } from "@otk/protocol";
import {
  type FailureValue,
  failureValue,
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import { createState } from "./state.ts";

export type ToolPart = Extract<Part, { kind: "tool" }>;

export type ToolDetailState =
  | { state: "idle" | "loading" }
  | { state: "ready"; call: ToolCall; part: ToolPart }
  | { state: "failed"; failure: FailureValue };

/** Borrowed on-demand detail owner for a collapsed tool call.
 * Only an open disclosure retains and fetches; collapsing keeps the cached
 * result in memory so re-expanding does not refetch. */
export interface ToolDetailOwner {
  readonly state: ToolDetailState;
  subscribe(listener: (state: ToolDetailState) => void): () => void;
  retain(): () => void;
  retry(): void;
}

export interface ToolDetails {
  get(messageID: string | undefined, partID: string): ToolDetailOwner;
  cached(partID: string): ToolCall | undefined;
  changed(messageID: string, partID?: string, next?: Message | Part): void;
  sync(): void;
  invalidate(): void;
  clear(): void;
  stop(): void;
}

function findToolPart(
  messages: Record<string, Message>,
  messageID: string | undefined,
  partID: string,
): { message: Message; part: ToolPart } | undefined {
  if (messageID) {
    const hinted = messages[messageID];
    const part = hinted?.parts.find((item) => item.id === partID);
    if (hinted && part?.kind === "tool") return { message: hinted, part };
  }
  for (const message of Object.values(messages)) {
    const part = message.parts.find((item) => item.id === partID);
    if (part?.kind === "tool") return { message, part };
  }
  return undefined;
}

function collapsedSignature(part: ToolPart): string {
  const { call } = part;
  return JSON.stringify([
    call.callID,
    call.status,
    call.collapsed ?? false,
    call.detailBytes ?? 0,
    call.time.start ?? null,
    call.time.end ?? null,
  ]);
}

/** Transcript-lifetime lazy-expand cache for collapsed tool parts. */
export function createToolDetails(options: {
  messages(): Record<string, Message>;
  load(
    messageID: string,
    partID: string,
    signal: AbortSignal,
  ): Promise<{ part: Part }>;
  limit: number;
  target?: FailureTarget;
  reportOperation?: OperationReportPort;
}): ToolDetails {
  type Entry = {
    owner: ToolDetailOwner;
    messageID: string;
    partID: string;
    signature: string;
    readers: number;
    setReady(part: ToolPart): void;
    invalidate(): void;
    dispose(): void;
  };

  const entries = new Map<string, Entry>();
  let alive = true;

  const trim = () => {
    for (const [id, entry] of entries) {
      if (entries.size <= options.limit) break;
      if (entry.readers) continue;
      entries.delete(id);
      entry.dispose();
    }
  };

  const get = (
    messageID: string | undefined,
    partID: string,
  ): ToolDetailOwner => {
    const cached = entries.get(partID);
    if (cached) {
      entries.delete(partID);
      entries.set(partID, cached);
      return cached.owner;
    }
    const located = findToolPart(options.messages(), messageID, partID);
    const alreadyFull = located && !located.part.call.collapsed;
    let current: ToolDetailState = alreadyFull
      ? { state: "ready", call: located.part.call, part: located.part }
      : { state: "idle" };
    const store = createState({ revision: 0 });
    const publish = (next: ToolDetailState) => {
      current = next;
      store.update((s) => s.revision++);
    };
    let active = alive && !!located;
    let generation = 0;
    let dirty = !alreadyFull;
    let pending: { abort: AbortController; generation: number } | undefined;

    const run = () => {
      if (!active || !entry.readers || pending || !dirty) return;
      const read = { abort: new AbortController(), generation };
      pending = read;
      dirty = false;
      publish({ state: "loading" });
      void Promise.resolve().then(() => {
        read.abort.signal.throwIfAborted();
        if (!entry.readers) {
          dirty = true;
          return;
        }
        return options.load(entry.messageID, partID, read.abort.signal);
      }).then((result) => {
        if (!result || !active || generation !== read.generation) return;
        if (result.part.kind !== "tool") {
          throw new Error("Expected tool part detail");
        }
        publish({
          state: "ready",
          call: result.part.call,
          part: result.part,
        });
      }, (error) => {
        if (!active || generation !== read.generation) return;
        options.reportOperation?.(operationFailure(error, {
          facts: { actionLabel: "Load tool details", target: options.target },
          severity: "quiet",
        }));
        publish({
          state: "failed",
          failure: failureValue(error, { actionLabel: "Load tool details" }),
        });
      }).finally(() => {
        if (pending !== read) return;
        pending = undefined;
        run();
      });
    };

    const entry: Entry = {
      messageID: located?.message.id ?? messageID ?? "",
      partID,
      signature: located ? collapsedSignature(located.part) : "",
      readers: 0,
      owner: {
        get state() {
          return current;
        },
        subscribe: (listener) => store.subscribe(() => listener(current)),
        retain() {
          if (!active) return () => {};
          entry.readers++;
          run();
          let retained = true;
          return () => {
            if (!retained) return;
            retained = false;
            entry.readers--;
            trim();
          };
        },
        retry() {
          entry.invalidate();
        },
      },
      setReady(part: ToolPart) {
        if (!active) return;
        generation++;
        pending?.abort.abort();
        pending = undefined;
        dirty = false;
        entry.signature = collapsedSignature(part);
        publish({ state: "ready", call: part.call, part });
      },
      invalidate() {
        if (!active) return;
        generation++;
        dirty = true;
        publish({ state: entry.readers ? "loading" : "idle" });
        queueMicrotask(run);
      },
      dispose() {
        active = false;
        generation++;
        pending?.abort.abort();
        pending = undefined;
        publish({ state: "idle" });
      },
    };

    if (active) {
      entries.set(partID, entry);
      queueMicrotask(trim);
    } else {
      publish({
        state: "failed",
        failure: failureValue(new Error("Tool detail unavailable"), {
          actionLabel: "Load tool details",
          reason: "This tool record is no longer available",
        }),
      });
    }
    return entry.owner;
  };

  return {
    get,
    cached(partID: string): ToolCall | undefined {
      const state = entries.get(partID)?.owner.state;
      return state?.state === "ready" ? state.call : undefined;
    },
    changed(messageID: string, partID?: string, next?: Message | Part) {
      for (const [id, entry] of entries) {
        if (entry.messageID !== messageID) continue;
        if (partID !== undefined && id !== partID) continue;
        const updated = next
          ? ("role" in next
            ? next.parts.find((item) => item.id === id)
            : next.id === id
            ? next
            : undefined)
          : undefined;
        if (updated?.kind === "tool") {
          if (!updated.call.collapsed) {
            entry.setReady(updated);
            continue;
          }
          const sig = collapsedSignature(updated);
          if (sig === entry.signature) continue;
          entry.signature = sig;
        }
        entry.invalidate();
      }
    },
    sync() {
      const messages = options.messages();
      for (const [id, entry] of entries) {
        const located = findToolPart(messages, entry.messageID, id);
        if (!located) {
          entries.delete(id);
          entry.dispose();
          continue;
        }
        entry.messageID = located.message.id;
        if (!located.part.call.collapsed) {
          if (
            entry.owner.state.state !== "ready" ||
            entry.owner.state.part !== located.part
          ) {
            entry.setReady(located.part);
          }
          continue;
        }
        const sig = collapsedSignature(located.part);
        if (sig !== entry.signature) {
          entry.signature = sig;
          entry.invalidate();
        }
      }
    },
    invalidate() {
      for (const entry of entries.values()) entry.invalidate();
    },
    clear() {
      for (const entry of entries.values()) entry.dispose();
      entries.clear();
    },
    stop() {
      alive = false;
      this.clear();
    },
  };
}
