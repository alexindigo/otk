// SPDX-License-Identifier: LGPL-3.0-only
import type { Message } from "./content.ts";
import type { PublicFailure } from "./requests.ts";
/** A failure record an adapter stored for a prompt handoff that never
 * reached native because the session was busy: before addendum 4 the ledger
 * already held that prompt as a wait. It carries no HTTP provenance, which
 * distinguishes it from native's own busy refusal (addendum 7). */
export function handoffDeferralFailure(
  failure: PublicFailure,
): boolean {
  const facts = failure.facts;
  return failure.code === "session.busy" &&
    facts?.action === "session.prompt" && facts.outcome === "rejected" &&
    facts.origin === "composer" && facts.status === undefined;
}

/** A stored record that is only such a deferral: it is read as the wait it
 * was, never as a failure card (addendum 7). */
export function storedHandoffDeferral(
  message: Message,
): boolean {
  return message.role === "context" && message.parts.length > 0 &&
    message.parts.every((part) =>
      part.kind === "external" && !!part.failure &&
      handoffDeferralFailure(part.failure)
    );
}
