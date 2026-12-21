// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type {
  DigestBoundary,
  TranscriptMetadata,
} from "./transcript-metadata.ts";
import type { Messages } from "./messages.ts";

export interface PrefetchInput {
  sessionID: string;
  directory: string;
  before: string;
  limit: number;
  cutoff?: string;
}
export interface PrefetchPage {
  page: Awaited<ReturnType<Messages["page"]>>;
  metadata?: TranscriptMetadata;
}

type ReadPageMetadata = (
  id: string,
  turns: readonly string[],
  signal: AbortSignal,
  cutoff?: string,
  boundary?: DigestBoundary,
) => Promise<TranscriptMetadata | undefined>;

/** Native speculation has background admission and the cache owner's signal. */
export async function readPrefetchedPage(
  messages: Pick<Messages, "page">,
  input: PrefetchInput,
  signal: AbortSignal,
  readMetadata?: ReadPageMetadata,
): Promise<PrefetchPage> {
  const page = await messages.page(
    input.sessionID,
    input.limit,
    input.before,
    input.directory,
    signal,
    "background",
  );
  signal.throwIfAborted();
  if (!readMetadata) return { page };
  const turns = new Set<string>();
  for (const { info } of page.items) {
    if (info.role === "assistant") turns.add(info.parentID ?? info.id);
  }
  const oldest = page.items[0]?.info;
  const metadata = await readMetadata(
    input.sessionID,
    [...turns],
    signal,
    input.cutoff,
    oldest && { messageID: oldest.id, created: oldest.time.created },
  );
  signal.throwIfAborted();
  return metadata ? { page, metadata } : { page };
}

/** Aggregate FIFO, charged for the complete retained key and encoded value. */
export class MessagePrefetchCache {
  #entries = new Map<
    string,
    { session: string; at: number; bytes: Uint8Array; size: number }
  >();
  #bytes = 0;
  constructor(
    readonly policy: { prefetchms: number; prefetchbytes: number },
    readonly now = () => performance.now(),
  ) {}
  #remove(key: string): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#bytes -= entry.size;
    this.#entries.delete(key);
  }
  #expire(): void {
    for (const [key, entry] of this.#entries) {
      if (this.now() - entry.at >= this.policy.prefetchms) this.#remove(key);
    }
  }
  get bytes(): number {
    this.#expire();
    return this.#bytes;
  }
  get(key: string): PrefetchPage | undefined {
    this.#expire();
    const entry = this.#entries.get(key);
    return entry && parseJson(new TextDecoder().decode(entry.bytes));
  }
  put(session: string, key: string, value: PrefetchPage): void {
    this.#expire();
    this.#remove(key);
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const size = bytes.length +
      new TextEncoder().encode(JSON.stringify([session, key])).length;
    if (size > this.policy.prefetchbytes) return;
    while (this.#bytes + size > this.policy.prefetchbytes) {
      this.#remove(this.#entries.keys().next().value!);
    }
    this.#entries.set(key, { session, at: this.now(), bytes, size });
    this.#bytes += size;
  }
  clear(session?: string): void {
    for (const [key, entry] of this.#entries) {
      if (session === undefined || entry.session === session) this.#remove(key);
    }
  }
}
