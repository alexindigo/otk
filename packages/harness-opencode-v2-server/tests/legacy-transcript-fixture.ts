// SPDX-License-Identifier: LGPL-3.0-only
import { Transcript } from "../transcript.ts";
import { MessageRecovery } from "../recovery.ts";

/** Direct native transcript fixtures awaiting conversion to the report host. */
export function legacyTranscriptFixture(
  options: Omit<
    Extract<
      ConstructorParameters<typeof Transcript>[0],
      { publication: unknown }
    >,
    "createRecovery"
  >,
): Transcript {
  return new Transcript({
    ...options,
    createRecovery(deps: ConstructorParameters<typeof MessageRecovery>[0]) {
      return new MessageRecovery(deps);
    },
  });
}
