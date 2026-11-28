// SPDX-License-Identifier: LGPL-3.0-only
import { boundaryActivity, type BoundaryView, lamp } from "@otk/client";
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
import { unknownPartPreview, unknownPartSource } from "./parts/unknown-part.ts";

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
      details={(hasSummary) => (
        <>
          <Show when={!hasSummary}>
            <div class="otk-boundary-record-details">
              <RecordDetails parameters={activity()?.parameters} />
              <Show when={!props.view.compaction && activity()?.body}>
                {(body) => (
                  <Blocks blocks={body()} conceal={props.prefs.conceal} />
                )}
              </Show>
            </div>
          </Show>
          <div class="otk-boundary-details">
            <Show when={props.view.time !== undefined}>
              <span>
                Recorded at <RecordedAt time={props.view.time!} />
              </span>
            </Show>
            <Show when={reference() || preview()}>
              <NativeSource
                presentation="flat"
                reference={reference()}
                preview={preview()}
                prefs={props.prefs}
              />
            </Show>
          </div>
        </>
      )}
    />
  );
}
