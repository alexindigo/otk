// SPDX-License-Identifier: LGPL-3.0-only
import { type PendingChoiceBytes, pendingChoiceBytes } from "./drafts.ts";
import type { ClientIntent } from "./requests.ts";

/** A choice owns the reference; the attachment store only keeps its bytes. */
export function projectChoiceIcon(
  scope: string,
  bytes: PendingChoiceBytes = pendingChoiceBytes(),
) {
  const key = (intent: ClientIntent) =>
    JSON.stringify([scope, intent.clientID, intent.key]);
  return {
    put: (intent: ClientIntent, value: string, field = "icon") =>
      bytes.store(key(intent), field, value),
    async get(intent: ClientIntent, field = "icon") {
      const value = await bytes.read(key(intent), field);
      if (value === undefined) {
        throw new Error("The pending project icon could not be restored");
      }
      return value;
    },
    remove: (intent: ClientIntent, field = "icon") =>
      bytes.drop(key(intent), field),
  };
}
