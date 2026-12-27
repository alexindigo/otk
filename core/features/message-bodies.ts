// SPDX-License-Identifier: LGPL-3.0-only
import { createHash } from "node:crypto";
import {
  type Message,
  type MessageBodyDigest,
  omitKnownBodies,
} from "@otk/protocol";

/** Identify a body by exactly what the wire carries. */
export function messageBodyDigest(message: Message): string {
  return createHash("sha256").update(JSON.stringify(message))
    .digest("base64url").slice(0, 22);
}

/** Leave out bodies the reader named. Each delivery stands on its own: an
 * earlier chunk of the same read may never have reached the reader. */
export function deliverBodies<T extends { items: Message[] }>(
  value: T,
  known: readonly MessageBodyDigest[] | undefined,
): T {
  return known
    ? {
      ...value,
      ...omitKnownBodies(value.items, new Map(known), messageBodyDigest),
    }
    : value;
}
