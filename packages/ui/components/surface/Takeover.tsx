// SPDX-License-Identifier: LGPL-3.0-only
import "./Takeover.css" with { type: "text" };
import { type Element, Show } from "solid-js";
import Surface, { SurfaceResponse } from "./Surface.tsx";
import ContentSlot from "../ContentSlot.tsx";
import { BoundDisclosure } from "../Disclosure.tsx";
import type { DisclosureState } from "@otk/client";

/**
 * The composer-area surface for approvals and questions: same box as the
 * composer. Collapsed, it keeps only its title and a one-line body.
 */
export default function Takeover(props: {
  title(trigger?: Element): Element;
  description?(open: () => boolean): Element;
  peek?: () => Element;
  actions?: () => Element;
  fold?: { binding: DisclosureState; name: "question" | "form" };
  triggerRef?(element: HTMLButtonElement): void;
  focusHome?(): void;
  notice?: () => Element;
  children: Element;
}): Element {
  const response = () => (
    <SurfaceResponse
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
    const heading = props.title(trigger?.());
    const description = props.description?.(open);
    return (
      <div
        ref={ref}
        class={["otk-takeover", { "is-noticed": !!props.notice }]}
        data-collapsed={open() ? "false" : "true"}
      >
        <Show when={!!props.notice}>
          {(_present) => (
            <div class="otk-takeover-notice">
              <ContentSlot content={props.notice} />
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
    : frame(() => true, response);
}
