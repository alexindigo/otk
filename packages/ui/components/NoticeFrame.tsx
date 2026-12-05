// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./NoticeFrame.css" with { type: "text" };
import { type Element, Show } from "solid-js";
import { dynamic } from "@solidjs/web";
import { nativeAttributes } from "./native-attributes.ts";
import type { FittedAction } from "./FittedActions.tsx";
import { ActivityIcon } from "./ChromeIcons.tsx";

export type NoticeRecordLayout = (props: {
  icon(): Element;
  children: Element;
  actions?: readonly FittedAction[];
}) => Element;

/** Shared joined notice frame; content and actions belong to its consumer. */
export default function NoticeFrame(props: {
  children: Element;
  /** A containing surface can supply its own frame paint and layout. */
  embedded?: boolean;
  class?: string;
}): Element {
  return (
    <div class={[props.class, { "otk-composer-notice": !props.embedded }]}>
      {props.children}
    </div>
  );
}

/** One primary notice row for facts, disclosures and failures. */
export function NoticeRow(props: {
  icon?: () => Element;
  children: Element;
  actions?: readonly FittedAction[];
  recordLayout?: NoticeRecordLayout;
  class?: string;
  /** Let the surrounding grid lay out the content directly. */
  inlineContent?: boolean;
  role?: "alert" | "status";
  "aria-label"?: string;
  "aria-atomic"?: "true";
  "aria-hidden"?: "true";
  focusable?: boolean;
  control?(control: { focus(): void }): void;
  onClick?(): void;
  tooltip?: string;
}): Element {
  const Control = dynamic(() => props.onClick ? "button" : "div");
  const native = nativeAttributes(() => ({ onClick: props.onClick }));
  return (
    <Control
      {...tooltip(props.onClick ? props.tooltip : undefined)}
      ref={(element: HTMLElement) => {
        native.ref(element);
        props.control?.({
          focus: () => {
            if (element.isConnected && element.getClientRects().length) {
              element.focus();
            }
          },
        });
      }}
      tabindex={props.focusable ? -1 : undefined}
      class={[props.class, { "otk-composer-notice-row": !props.inlineContent }]}
      type={props.onClick ? "button" : undefined}
      role={props.role}
      aria-label={props["aria-label"]}
      aria-atomic={props["aria-atomic"]}
      aria-hidden={props["aria-hidden"]}
      {...native.attributes}
    >
      <Show
        when={props.icon && props.recordLayout}
        fallback={
          <div
            class={props.inlineContent
              ? "otk-notice-inline-content"
              : "otk-composer-notice-content"}
          >
            {props.children}
          </div>
        }
      >
        {(layout) =>
          layout()({
            icon: () => (
              <span class="otk-composer-notice-icon">
                {props.icon?.() ?? <ActivityIcon />}
              </span>
            ),
            get actions() {
              return props.actions;
            },
            get children() {
              return (
                <div class="otk-composer-notice-content">{props.children}</div>
              );
            },
          })}
      </Show>
    </Control>
  );
}
