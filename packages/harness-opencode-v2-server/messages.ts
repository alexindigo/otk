// SPDX-License-Identifier: LGPL-3.0-only
import {
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "./native-failures.ts";
import { boundImageResponse, imageEncodedLimit } from "./image-reads.ts";
import {
  errorTag,
  type OpenCodeClient,
  type V2Client,
  V2HttpFailure,
  V2MissingSession,
} from "./client.ts";
import type { NativeReadLane } from "./read-admission.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import type { V2Event } from "./stream.ts";
export type NativeMessage = Awaited<
  ReturnType<OpenCodeClient["message"]["list"]>
>["data"][number];
export type MessageReadPurpose = "foreground" | "history";

function messageReadLane(
  purpose: MessageReadPurpose | undefined,
  defaultLane: NativeReadLane,
): NativeReadLane {
  if (purpose === "history") return "background";
  return purpose === "foreground" ? "interactive" : defaultLane;
}
import type { NativeSession } from "./metadata.ts";
export type { NativeSession } from "./metadata.ts";
/** Exact stock inventory, not prefix suppression: future subtypes stay records. */
const nativeSessionEvents = new Set([
  "created",
  "forked",
  "renamed",
  "moved",
  "metadata.updated",
  "archived",
  "unarchived",
  "deleted",
  "viewed",
  "permissions",
  "usage.recorded",
  "usage.updated",
  "agent.selected",
  "model.selected",
  "message.content.updated",
  "execution.started",
  "execution.succeeded",
  "execution.failed",
  "execution.interrupted",
  "retry.scheduled",
  "inbox.enqueued",
  "inbox.delivered",
  "inbox.cancelled",
  "inbox.delivery.changed",
  "step.started",
  "step.first-token",
  "step.streamed",
  "step.ended",
  "step.failed",
  "text.started",
  "text.delta",
  "text.ended",
  "reasoning.started",
  "reasoning.delta",
  "reasoning.ended",
  "tool.input.started",
  "tool.input.delta",
  "tool.input.ended",
  "tool.called",
  "tool.progress",
  "tool.success",
  "tool.failed",
  "compaction.started",
  "compaction.delta",
  "compaction.ended",
  "compaction.failed",
  "synthetic",
  "instructions.updated",
  "skill.activated",
  "shell.started",
  "shell.ended",
  "revert.staged",
  "revert.cleared",
  "revert.committed",
].map((name) => `session.${name}`));
export const knownSessionEvent = (type: string): boolean =>
  nativeSessionEvents.has(type);
/** Mirror stock message-updater before the shared record classifier.
 * For instruction sync, null is authoritative absence, not a failed mapping. */
export function eventMessage(
  event: V2Event,
  previous?: NativeSession,
): NativeMessage | null | undefined {
  const d = event.data, id = event.id?.replace(/^evt_/, "msg_");
  if (event.type === "session.instructions.updated" && d.text === undefined) {
    return null;
  }
  if (!id) return;
  const boundary = {
    id,
    metadata: event.metadata,
    time: { created: event.created ?? Date.now() },
  };
  if (event.type === "session.agent.selected") {
    return {
      ...boundary,
      type: "agent-switched",
      agent: d.agent,
      previous: d.previous ?? previous?.agent ?? undefined,
    } as NativeMessage;
  }
  if (event.type === "session.model.selected") {
    return {
      ...boundary,
      type: "model-switched",
      model: d.model,
      previous: d.previous ?? previous?.model ?? undefined,
    } as NativeMessage;
  }
  if (event.type === "session.moved") {
    return {
      ...boundary,
      type: "location-switched",
      location: d.location,
      projectID: d.projectID,
      subpath: d.subpath,
      previous: previous
        ? {
          location: previous.location,
          projectID: previous.projectID,
          subpath: previous.subpath,
        }
        : undefined,
    } as NativeMessage;
  }
  if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)) {
    if (event.type.endsWith("interrupted") && d.reason === "shutdown") return;
    return {
      ...boundary,
      type: "idle",
      outcome: event.type.split(".").at(-1),
      ...(d.error ? { error: d.error } : {}),
    } as NativeMessage;
  }
  if (typeof d.text !== "string") return;
  const common = {
    id,
    text: d.text,
    time: { created: event.created ?? Date.now() },
  };
  if (event.type === "session.synthetic") {
    return {
      ...common,
      type: "synthetic",
      description: d.description,
      metadata: d.metadata,
    } as NativeMessage;
  }
  if (event.type === "session.instructions.updated") {
    const sources = Object.keys(
      d.delta && typeof d.delta === "object" ? d.delta : {},
    );
    return {
      ...common,
      type: "system",
      description: `Instructions updated: ${sources.join(", ")}`,
      metadata: {
        ...event.metadata,
        notice: "instructions",
        instructionSources: sources,
      },
    };
  }
  if (event.type === "session.skill.activated") {
    return {
      ...common,
      type: "skill",
      skill: d.id,
      name: d.name,
      metadata: event.metadata,
    } as NativeMessage;
  }
}
export interface NativePage {
  items: NativeMessage[];
  next?: string;
}
export const SCAN_ROWS = 200;
export function nativeCursor(id: string): string {
  return btoa(JSON.stringify({ id, order: "desc", direction: "next" }))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
export function nativeForwardCursor(id: string): string {
  return btoa(JSON.stringify({ id, order: "asc", direction: "next" }))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
type InboxRead =
  | {
    state: "available";
    items: Awaited<ReturnType<OpenCodeClient["session"]["inbox"]["list"]>>;
  }
  | { state: "unsupported"; diagnosticID: string };
type ExactMessage =
  | { state: "available"; message: NativeMessage }
  | { state: "absent" };

function exactMissingMessage(cause: unknown, sessionID: string, id: string) {
  const http = cause instanceof OperationFailure ? cause.cause : undefined;
  if (
    !(http instanceof V2HttpFailure) || http.status !== 404 ||
    http._tag !== "MessageNotFoundError"
  ) return false;
  const body = http.cause as { sessionID?: string; messageID?: string };
  return body.sessionID === sessionID && body.messageID === id;
}

/** One bounded native collection reader. Cursor requests NEVER include order. */
export class Messages {
  /** Capability absence belongs to one endpoint generation, not one page. */
  #unsupportedInbox = new WeakMap<V2Client, OperationFailure>();
  #supportedInbox = new WeakSet<V2Client>();
  #inboxProbe = new WeakMap<V2Client, Promise<void>>();
  #anchoredPaging = new WeakMap<V2Client, boolean>();
  constructor(readonly client: () => V2Client) {}
  async supportsAnchoredPaging(
    id: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const client = this.client();
    const known = this.#anchoredPaging.get(client);
    if (known !== undefined) return known;
    await this.page(id, 1, undefined, signal);
    return this.#anchoredPaging.get(client) ?? false;
  }
  async inbox(
    id: string,
    signal: AbortSignal,
    imageBudget?: number,
    purpose?: "send",
  ): Promise<InboxRead> {
    ids.decode(id);
    signal.throwIfAborted();
    const client = this.client();
    // Concurrent session acquisitions share capability discovery, never bodies.
    const pending = !this.#supportedInbox.has(client)
      ? this.#inboxProbe.get(client)
      : undefined;
    if (pending) {
      let abort!: () => void;
      const waiting = new Promise<void>((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        pending.then(resolve, reject);
      });
      try {
        await client.wait(waiting);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
    signal.throwIfAborted();
    const unsupported = this.#unsupportedInbox.get(client);
    if (unsupported) {
      client.signal.throwIfAborted();
      return { state: "unsupported", diagnosticID: unsupported.diagnosticID };
    }
    const reading = this.#inbox(id, signal, client, imageBudget, purpose);
    if (this.#supportedInbox.has(client)) return await reading;
    const probe = reading.then(() => {}, () => {});
    this.#inboxProbe.set(client, probe);
    try {
      return await reading;
    } finally {
      if (this.#inboxProbe.get(client) === probe) {
        this.#inboxProbe.delete(client);
      }
    }
  }
  async #inbox(
    id: string,
    signal: AbortSignal,
    client: V2Client,
    imageBudget?: number,
    purpose?: "send",
  ): Promise<InboxRead> {
    try {
      const items = await client.read(
        (api) =>
          api.session.inbox.list({ sessionID: ids.decode(id) }, { signal }),
        signal,
        purpose === "send"
          ? "control"
          : imageBudget === undefined
          ? "interactive"
          : "bulk",
        imageBudget === undefined
          ? undefined
          : (response) =>
            boundImageResponse(response, imageEncodedLimit(imageBudget)),
      );
      this.#supportedInbox.add(client);
      return { state: "available", items };
    } catch (cause) {
      // Native missing-session tags are classified separately by V2Client. Only
      // an absent/unsupported route proves this optional capability unavailable.
      if (
        !(cause instanceof OperationFailure) ||
        ![404, 405, 501].includes(cause.facts?.status ?? 0)
      ) throw cause;
      this.#unsupportedInbox.set(client, cause);
      return { state: "unsupported", diagnosticID: cause.diagnosticID };
    }
  }
  async forward(
    id: string,
    cursor: string,
    signal: AbortSignal,
    purpose?: MessageReadPurpose,
  ): Promise<NativePage> {
    const result = await this.client().read(
      (api) =>
        api.message.list({
          sessionID: ids.decode(id),
          cursor,
          limit: SCAN_ROWS,
        }, { signal }),
      signal,
      messageReadLane(purpose, "interactive"),
    );
    return {
      items: [...result.data],
      next: result.data.length === SCAN_ROWS
        ? result.cursor.next ?? undefined
        : undefined,
    };
  }
  async page(
    id: string,
    limit: number,
    cursor?: string,
    signal?: AbortSignal,
    type?: NativeMessage["type"],
    purposeOrLane?: MessageReadPurpose | "bulk" | "background",
  ): Promise<NativePage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SCAN_ROWS) {
      throw new RangeError("Invalid message page size");
    }
    const client = this.client();
    const result = await client.read(
      (api) =>
        api.message.list({
          sessionID: ids.decode(id),
          limit,
          ...(cursor ? { cursor } : { order: "desc" as const }),
          ...(type ? { type } : {}),
        }, { signal }),
      signal,
      purposeOrLane === "bulk" || purposeOrLane === "background"
        ? purposeOrLane
        : messageReadLane(purposeOrLane, "bulk"),
    );
    // Only synthesize anchored cursors when a real first page exhibits the
    // stock dialect. Otherwise keep following the server's opaque tokens.
    const last = result.data.at(-1);
    if (!cursor && last && result.cursor.next) {
      this.#anchoredPaging.set(
        client,
        result.cursor.next === nativeCursor(last.id),
      );
    }
    return {
      items: [...result.data].reverse(),
      next: result.data.length === limit
        ? result.cursor.next ?? undefined
        : undefined,
    };
  }
  async get(
    id: string,
    messageID: string,
    signal?: AbortSignal,
    purpose?: MessageReadPurpose,
  ): Promise<NativeMessage> {
    return await this.client().read(
      (api) =>
        api.session.message.get({ sessionID: ids.decode(id), messageID }, {
          signal,
        }),
      signal,
      messageReadLane(purpose, "interactive"),
    );
  }
  async exact(
    id: string,
    messageID: string,
    signal: AbortSignal,
  ): Promise<ExactMessage> {
    try {
      return {
        state: "available",
        message: await this.get(id, messageID, signal),
      };
    } catch (cause) {
      signal.throwIfAborted();
      if (exactMissingMessage(cause, ids.decode(id), messageID)) {
        return { state: "absent" };
      }
      throw cause;
    }
  }
  async imageMessage(
    id: string,
    messageID: string,
    budget: number,
    signal: AbortSignal,
  ): Promise<NativeMessage | undefined> {
    try {
      return await this.client().read(
        (api) =>
          api.session.message.get({ sessionID: ids.decode(id), messageID }, {
            signal,
          }),
        signal,
        "bulk",
        (response) => boundImageResponse(response, imageEncodedLimit(budget)),
      );
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof V2MissingSession ||
        errorTag(error) === "MessageNotFoundError"
      ) return;
      throw error;
    }
  }

  imageMedia(
    hash: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    return this.client().read(
      (api) => api.experimental.media.get({ hash }, { signal }),
      signal,
      "bulk",
      (response) => boundImageResponse(response, maxBytes),
    );
  }
  /** Untested servers keep ownership of their opaque continuation format. */
  async before(
    id: string,
    cutoff: string,
    signal: AbortSignal,
    purpose?: MessageReadPurpose,
  ): Promise<NativePage> {
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const page = await this.page(
        id,
        10,
        cursor,
        signal,
        undefined,
        purpose,
      );
      const boundary = page.items.findIndex((message) => message.id === cutoff);
      if (boundary !== -1) {
        return { items: page.items.slice(0, boundary), next: page.next };
      }
      cursor = page.next;
    } while (cursor);
    throw new HarnessError(
      "cursor-stale",
      "Revert boundary changed. Refresh messages.",
    );
  }
}
