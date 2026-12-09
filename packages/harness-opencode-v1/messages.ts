// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError, imageEncodedLimit } from "@otk/harness";
import type { Client } from "./client.ts";
import type { Info, RawPart } from "./types.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
export const NATIVE_SCAN_ROWS = 100;

export interface NativeMessage {
  info: Info;
  parts: RawPart[];
}

/** The only collection endpoint owner. Even metadata scans release each page. */
export class Messages {
  /** Only this native owner constructs the pinned 1.x creation-clock cursor. */
  cursor(id: string, time: number): string {
    return btoa(JSON.stringify({ id, time })).replaceAll("+", "-").replaceAll(
      "/",
      "_",
    ).replace(/=+$/, "");
  }
  afterConsumed(
    items: readonly NativeMessage[],
    selected: ReadonlySet<string>,
  ): string | undefined {
    const oldest = items.find(({ info }) => selected.has(info.id))?.info;
    return oldest && this.cursor(oldest.id, oldest.time.created);
  }
  constructor(
    readonly client: Client,
    readonly directory: (id: string) => string | undefined,
  ) {}
  async page(
    id: string,
    limit: number,
    before?: string,
    directory: string | undefined = this.directory(id),
    signal?: AbortSignal,
    foreground = false,
  ): Promise<{
    items: NativeMessage[];
    next?: string;
  }> {
    // Stock treats both an absent limit and zero as "all messages".
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new HarnessError("params", "limit must be 1..200");
    }
    const response = await this.client.request(
      `/session/${encodeURIComponent(ids.decode(id))}/message`,
      {
        lane: foreground ? "control" : "interactive",
        query: { directory, limit, before },
        signal,
      },
    );
    const items: NativeMessage[] = await this.client.wait(response.json());
    const next = response.headers.get("x-next-cursor") ?? undefined;
    if (next && (next === before || !items.length)) {
      throw new Error("Harness message pagination did not advance");
    }
    return { items, next };
  }
  async *scan(
    id: string,
    directory: string | undefined = this.directory(id),
    signal?: AbortSignal,
  ): AsyncIterable<NativeMessage> {
    let before: string | undefined;
    do {
      signal?.throwIfAborted();
      const page = await this.page(
        id,
        NATIVE_SCAN_ROWS,
        before,
        directory,
        signal,
      );
      signal?.throwIfAborted();
      yield* page.items;
      before = page.next;
    } while (before);
  }
  async get(
    id: string,
    message: string,
    signal?: AbortSignal,
    directory: string | undefined = this.directory(id),
    attachmentBudget?: number,
  ): Promise<NativeMessage> {
    return await this.client.json<NativeMessage>(
      `/session/${encodeURIComponent(ids.decode(id))}/message/${
        encodeURIComponent(message)
      }`,
      {
        lane: "interactive",
        query: { directory },
        signal,
        maxResponseBytes: attachmentBudget === undefined
          ? undefined
          : imageEncodedLimit(attachmentBudget),
      },
    );
  }
}
