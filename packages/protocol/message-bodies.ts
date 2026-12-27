// SPDX-License-Identifier: LGPL-3.0-only
import type { Message } from "./content.ts";

/** One message body and the digest of exactly what the server delivered. */
export type MessageBodyDigest = readonly [id: string, digest: string];

const MAX_BODY_ID_LENGTH = 4096;
const MAX_BODY_DIGEST_LENGTH = 128;

/** Accept a reader's bounded list of held bodies, or refuse the whole list. */
export function messageBodyDigests(
  value: unknown,
  limit: number,
): MessageBodyDigest[] | undefined {
  if (!Array.isArray(value) || value.length > limit) return;
  const known: MessageBodyDigest[] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length !== 2) return;
    const [id, digest] = row;
    if (
      typeof id !== "string" || !id || id.length > MAX_BODY_ID_LENGTH ||
      typeof digest !== "string" || !digest ||
      digest.length > MAX_BODY_DIGEST_LENGTH
    ) return;
    known.push([id, digest]);
  }
  return known;
}

/** Name every body in order, and leave out those the reader already holds. */
export function omitKnownBodies(
  items: readonly Message[],
  known: ReadonlyMap<string, string>,
  digest: (message: Message) => string,
): { items: Message[]; bodies: MessageBodyDigest[] } {
  const bodies = items.map((message): MessageBodyDigest => [
    message.id,
    digest(message),
  ]);
  return {
    items: items.filter(({ id }, index) => known.get(id) !== bodies[index][1]),
    bodies,
  };
}

/** Rebuild the full ordered list. Undefined means a named body is missing,
 * so the caller must read again rather than show an incomplete page. */
export function restoreKnownBodies(
  items: readonly Message[],
  bodies: readonly MessageBodyDigest[] | undefined,
  held: (id: string, digest: string) => Message | undefined,
): Message[] | undefined {
  if (!bodies) return [...items];
  const sent = new Map(items.map((message) => [message.id, message]));
  const restored: Message[] = [];
  for (const [id, digest] of bodies) {
    const message = sent.get(id) ?? held(id, digest);
    if (!message) return;
    restored.push(message);
  }
  return restored;
}
