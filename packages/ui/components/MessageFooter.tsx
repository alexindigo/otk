// SPDX-License-Identifier: LGPL-3.0-only
import "./MessageFooter.css" with { type: "text" };
import { type Element, Show } from "solid-js";
import Clock from "./Clock.tsx";
import { MetaItem, MetaRow } from "./ChromeMeta.tsx";
import MessageActions from "./MessageActions.tsx";
import {
  type ContentTarget,
  transcriptDisclosureIdentity,
} from "../features/transcript-context.tsx";
import Disclosure, { useDisclosures } from "./Disclosure.tsx";

export interface FooterCompletion {
  key: string;
  body(): Element;
}

/** One persistent metadata/action track, independent of pointer ownership. */
export default function MessageFooter(props: {
  at?: number;
  duration?: Element;
  leading?: Element;
  work?: Element;
  whole?: boolean;
  intrinsic?: boolean;
  children?: Element;
  completion?: FooterCompletion;
  class?: string;
  ref?(element: HTMLElement): void;
  actions?: { kind: "prompt" | "reply"; target: ContentTarget };
}) {
  const identify = transcriptDisclosureIdentity();
  const footer = (completion?: Element) => (
    <footer
      ref={props.ref}
      class={["otk-message-footer", props.class, {
        "has-whole-details": props.whole,
      }]}
    >
      <MetaRow
        class="otk-message-details"
        whole={props.whole}
        intrinsic={props.intrinsic}
      >
        {props.leading}
        <Show when={props.at !== undefined}>
          <Show when={props.whole} fallback={<Clock at={props.at!} />}>
            <MetaItem>
              <Clock at={props.at!} />
            </MetaItem>
          </Show>
        </Show>
        {props.duration}
        {props.work}
        {completion}
        {props.children}
      </MetaRow>
      <Show when={props.actions}>
        {(actions) => <MessageActions {...actions()} />}
      </Show>
    </footer>
  );
  const disclosures = useDisclosures();
  // Keep one persistent footer shell so arriving completion records never
  // unmount or drop focus from WorkStrip or other footer controls.
  if (!disclosures) return footer();
  return (
    <Disclosure
      tooltip="Completion details - show or hide how this reply finished."
      kind="silent"
      identity={identify({ owner: props.completion?.key ?? "" })}
      input={{ category: "record" }}
      variant="compact"
      label="Completion details"
      hasContent={() => !!props.completion}
      layout={({ trigger, region }) => (
        <>
          {footer(
            <Show when={props.completion?.key}>
              <MetaItem rank={0} required>{trigger()}</MetaItem>
            </Show>,
          )}
          <Show when={props.completion?.key}>{region()}</Show>
        </>
      )}
    >
      {() => props.completion?.body()}
    </Disclosure>
  );
}
