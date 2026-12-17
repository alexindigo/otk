// SPDX-License-Identifier: LGPL-3.0-only
import {
  boundaryActivity,
  type BoundaryView,
  lamp,
  lampRunning,
} from "@otk/client";
import { entityKey, type Preferences } from "@otk/protocol";
import { createMemo, Show } from "solid-js";
import { useContentIdentity } from "../features/transcript-context.tsx";
import { useOptionalSessionPorts } from "../registries/session.tsx";
import Blocks from "./Blocks.tsx";
import Boundary from "./Boundary.tsx";
import FailureContent from "./FailureContent.tsx";
import StatusLight from "./StatusLight.tsx";
import NativeSource from "./parts/NativeSource.tsx";
import {
  RecordDetails,
  RecordedAt,
  recordFailure,
} from "./parts/RecordDetails.tsx";
import {
  unknownPartHasPreview,
  unknownPartPreview,
  unknownPartSource,
} from "./parts/unknown-part.ts";

export default function RecordBoundary(props: {
  view: BoundaryView;
  prefs: Preferences;
  triggerRef?(element: HTMLButtonElement): void;
}) {
  const session = useOptionalSessionPorts();
  const identity = useContentIdentity();
  const part = () => props.view.part;
  const activity = () => boundaryActivity(part());
  const failure = createMemo(() => recordFailure(part(), identity));
  const name = () => {
    const value = part();
    return value.kind === "external" ? value.name : undefined;
  };
  const preview = createMemo(() => unknownPartPreview(part()));
  const reference = () => unknownPartSource(part());
  const source = () =>
    reference() !== undefined || unknownPartHasPreview(part());
  const detail = createMemo(() => {
    const parameters = activity()?.parameters;
    const blocks = props.view.compaction ? undefined : activity()?.body;
    return {
      parameters: parameters?.length ? parameters : undefined,
      blocks: blocks?.length ? blocks : undefined,
      time: props.view.time,
      source: source(),
    };
  });
  const hasDetails = () => {
    const { parameters, blocks, time, source } = detail();
    return time !== undefined || source ||
      !props.view.summary?.length && !!(parameters || blocks);
  };
  return (
    <Boundary
      view={props.view}
      prefs={props.prefs}
      clock={session?.liveClock}
      workingLamp={() => (
        <StatusLight
          small
          state={lamp(
            session?.entities?.(),
            entityKey(
              "session",
              identity.sessionID ?? session?.sessionID() ?? "",
            ),
          )}
          running={lampRunning(
            session?.entities?.(),
            entityKey(
              "session",
              identity.sessionID ?? session?.sessionID() ?? "",
            ),
          )}
        />
      )}
      nativeRecord={name()}
      triggerRef={props.triggerRef}
      failure={
        <Show when={failure()}>
          {(value) => (
            <FailureContent
              class="otk-boundary-failure"
              placement="record"
              intrinsic
              fullReason
              failure={value()}
              signal={false}
            />
          )}
        </Show>
      }
      hasDetails={hasDetails}
      details={(hasSummary) => (
        <>
          <Show when={!hasSummary && (detail().parameters || detail().blocks)}>
            <div class="otk-boundary-record-details">
              <RecordDetails parameters={detail().parameters} />
              <Show when={detail().blocks}>
                {(body) => (
                  <Blocks blocks={body()} conceal={props.prefs.conceal} />
                )}
              </Show>
            </div>
          </Show>
          <Show when={detail().time !== undefined || detail().source}>
            <div class="otk-boundary-details">
              <Show when={detail().time !== undefined}>
                <span>
                  Recorded at <RecordedAt time={detail().time!} />
                </span>
              </Show>
              <Show when={detail().source}>
                <NativeSource
                  presentation="flat"
                  reference={reference()}
                  preview={preview()}
                  prefs={props.prefs}
                />
              </Show>
            </div>
          </Show>
        </>
      )}
    />
  );
}
