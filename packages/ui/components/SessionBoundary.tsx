// SPDX-License-Identifier: LGPL-3.0-only
import { boundaryView } from "@otk/client";
import type { Message, Preferences } from "@otk/protocol";
import { createMemo, type Element, onSettled, Show } from "solid-js";
import {
  ContentIdentityProvider,
  sourceRegion,
} from "../features/transcript-context.tsx";
import RecordBoundary from "./RecordBoundary.tsx";

/** Bind a top-level boundary to the entry and all its native members. */
export default function SessionBoundary(props: {
  entry: string;
  fallback(): Element;
  members: readonly string[];
  read(id: string): Message | undefined;
  progress?: string;
  current: boolean;
  prefs: Preferences;
  sidecarId?: string;
  sessionTitle?: string;
  directory?: string;
  control(reveal: () => void): () => void;
}) {
  const view = createMemo(() =>
    boundaryView(
      props.members.flatMap((id) => props.read(id) ?? []),
      {
        live: !!props.progress && props.members.includes(props.progress),
        current: props.current,
      },
    )
  );
  const attach = sourceRegion(() => props.entry);
  let article!: HTMLElement;
  let trigger: HTMLButtonElement | undefined;
  return (
    <Show when={view()} fallback={props.fallback()}>
      {(value) => {
        onSettled(() =>
          props.control(() => {
            (trigger ?? article).focus({ preventScroll: true });
          })
        );
        return (
          <article
            class="otk-message"
            data-role="context"
            data-message={props.entry}
            data-record-members={JSON.stringify(props.members)}
            tabindex="-1"
            ref={(el) => {
              article = el;
              attach(el);
            }}
          >
            <ContentIdentityProvider
              value={{
                sidecarId: props.sidecarId,
                sessionID: props.read(props.entry)?.sessionID,
                label: props.sessionTitle,
                messageID: props.members.at(-1),
                ownerID: props.entry,
                partID: value().part.id,
                directory: props.directory,
              }}
            >
              <RecordBoundary
                view={value()}
                prefs={props.prefs}
                triggerRef={(el) => trigger = el}
              />
            </ContentIdentityProvider>
          </article>
        );
      }}
    </Show>
  );
}
