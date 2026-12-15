// SPDX-License-Identifier: LGPL-3.0-only
import "./Takeover.css" with { type: "text" };
import { type Element, Show } from "solid-js";
import Surface, { SurfaceResponse } from "./Surface.tsx";
import ContentSlot from "../ContentSlot.tsx";
import { BoundDisclosure } from "../Disclosure.tsx";
import type { AttentionRequest, DisclosureState, Feedback } from "@otk/client";
import ComposerNotice from "../ComposerNotice.tsx";
import OperationFeedback from "../OperationFeedback.tsx";
import TakeoverHeader, { type TakeoverHeading } from "../TakeoverHeader.tsx";

/**
 * The composer-area surface for approvals and questions: same box as the
 * composer. Collapsed, it keeps only its title and a one-line body.
 */
export default function Takeover(props: {
  request: AttentionRequest;
  collapsed?: { label: string; controls: Element };
  heading: () => TakeoverHeading;
  /** Interactive heading content has a lifetime independent of heading text. */
  topic?: Element;
  description?(open: () => boolean): Element;
  peek?: () => Element;
  actions?: () => Element;
  bodyLabel?: string;
  fill?: boolean;
  fold?: { binding: DisclosureState; name: "question" | "form" };
  triggerRef?(element: HTMLButtonElement): void;
  focusHome?(): void;
  notice?: () => Element;
  responseFeedback?: Feedback;
  responseControl?(control: { focus(): void }): void;
  children?: Element;
}): Element {
  const response = () => (
    <SurfaceResponse
      bodyLabel={props.bodyLabel}
      actions={props.actions
        ? <ContentSlot content={props.actions} />
        : undefined}
    >
      {props.children}
    </SurfaceResponse>
  );
  const frame = (
    open: () => boolean,
    body: () => Element,
    trigger?: () => Element,
    ref?: (element: HTMLElement) => void,
  ) => {
    const heading = (
      <TakeoverHeader
        request={props.request}
        heading={props.heading()}
        topic={props.topic}
        trigger={props.collapsed?.controls ?? trigger?.()}
        compact={!!props.collapsed}
      />
    );
    const description = props.description?.(open);
    return (
      <div
        ref={ref}
        role={props.collapsed ? "region" : undefined}
        aria-label={props.collapsed?.label}
        class={["otk-takeover", {
          "is-noticed": !!(props.responseFeedback || props.notice),
          "otk-takeover-hidden": !!props.collapsed,
          "fills-slot": props.fill,
        }]}
        data-collapsed={open() ? "false" : "true"}
      >
        <Show when={!!(props.responseFeedback || props.notice)}>
          {(_present) => (
            <div class="otk-takeover-notice">
              <Show
                when={props.responseFeedback}
                fallback={<ContentSlot content={props.notice} />}
              >
                {(feedback) => (
                  <ComposerNotice>
                    <OperationFeedback
                      feedback={feedback()}
                      control={props.responseControl}
                    />
                  </ComposerNotice>
                )}
              </Show>
            </div>
          )}
        </Show>
        <Surface
          density="composer"
          layout="fill"
          title={heading}
          description={description}
          response={() => (
            <>
              {body()}
              <Show when={!open() && props.peek}>
                {(peek) => <SurfaceResponse>{peek()()}</SurfaceResponse>}
              </Show>
            </>
          )}
        />
      </div>
    );
  };
  return props.fold
    ? (
      <BoundDisclosure
        kind="takeover"
        binding={props.fold.binding}
        variant="compact"
        class="otk-takeover-collapse"
        triggerRef={props.triggerRef}
        regionLayout="flow"
        label={`Respond to the ${props.fold.name}`}
        hasContent={() => true}
        focusHome={props.focusHome}
        layout={(slots) =>
          frame(slots.open, slots.region, slots.trigger, slots.frame)}
        accessibleLabel={props.fold.binding.open()
          ? `Hide the ${props.fold.name}`
          : `Show the ${props.fold.name}`}
        tooltip={`Pending request - ${
          props.fold.binding.open() ? "hide" : "show"
        } its response controls.`}
      >
        {response}
      </BoundDisclosure>
    )
    : frame(
      () => !props.collapsed,
      () => props.collapsed ? undefined : response(),
    );
}
