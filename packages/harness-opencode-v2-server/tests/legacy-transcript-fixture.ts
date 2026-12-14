// SPDX-License-Identifier: LGPL-3.0-only
import { fixtureResultPart } from "../../../tests/support/transcript-observation.ts";
import { Transcript } from "../transcript.ts";
import { MessageRecovery } from "../recovery.ts";
import { fixturePageReader } from "../../../tests/support/transcript-publication.ts";

/** Direct native transcript fixtures awaiting conversion to the report host. */
export function legacyTranscriptFixture(
  options: Omit<
    Extract<
      ConstructorParameters<typeof Transcript>[0],
      { publication: unknown }
    >,
    "createRecovery" | "readPage" | "projectPart"
  >,
): Transcript {
  return new Transcript({
    ...options,
    projectPart: fixtureResultPart,
    readPage: fixturePageReader(options.publication.replay),
    createRecovery(deps: ConstructorParameters<typeof MessageRecovery>[0]) {
      return new MessageRecovery(deps);
    },
  });
}
