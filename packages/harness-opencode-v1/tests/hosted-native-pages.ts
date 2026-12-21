// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, SessionID, StreamID } from "@otk/contract";
import { hostedRegistration } from "../../../tests/support/hosted-registration.ts";
import type { testPublication } from "../../../tests/support/transcript-publication.ts";
import type { cfg } from "../../../tests/support/config.ts";
import type { Transcript } from "../transcript.ts";

export function hostedNativePages(
  transcript: Transcript,
  settings: ReturnType<typeof cfg>,
  publication: ReturnType<typeof testPublication>,
) {
  let report: Context["report"];
  let stream: StreamID;
  function lifecycle() {
    return Promise.resolve({});
  }
  function unexpectedRead(): Promise<never> {
    return Promise.reject(new Error("Unexpected session read"));
  }
  const { core } = hostedRegistration(
    {
      core: 1,
      kind: "opencode-v1",
      displayName: "OpenCode",
      sessionCodes: { mint: "opcv1", accept: ["opcv1"] },
      create(context) {
        report = context.report;
        return {
          start() {
            ({ stream } = report.open({ instanceRestarted: true }));
            return lifecycle();
          },
          stop: lifecycle,
          retire: lifecycle,
          sessions: {
            get: unexpectedRead,
            list: unexpectedRead,
            children: unexpectedRead,
            identities: unexpectedRead,
          },
          messages: {
            list({ id, before }, { signal }) {
              return transcript.readPageFacts(id, before, signal);
            },
            scalars(input, { signal }) {
              return transcript.readPageScalars(input, signal);
            },
          },
          capabilities: {
            "messages.snapshot": {
              snapshot({ id, before, scope }, { signal }) {
                return transcript.readSnapshotFacts(id, before, scope, signal);
              },
              metadata({ id }, { signal }) {
                return transcript.readSnapshotMetadata(id, signal);
              },
            },
          },
        };
      },
    },
    settings.messages,
    publication,
  );
  return {
    core,
    async start(
      id: SessionID,
      invalidate: (value: unknown) => void = () => {},
    ) {
      await core.start({
        invalidate,
        connection() {},
        indexReset() {},
        indexUpsert() {},
        indexRemove() {},
        content() {},
        bootstrapComplete() {},
      });
      report.transcript({ stream, session: id, snapshot: { messages: [] } });
    },
  };
}
