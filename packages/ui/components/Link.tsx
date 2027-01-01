// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, Show } from "solid-js";
import { safeLinkDestination } from "@otk/client";
import { linkContext } from "../features/link-target.ts";
import { contextTarget } from "./context-target.ts";
import { tooltip } from "./tooltip.ts";

/** One semantic link element; callers supply the destination and existing paint. */
export default function Link(props: {
  href?: string;
  class?: string;
  description: string;
  newTab?: boolean;
  children: Element;
}) {
  const destination = () => safeLinkDestination(props.href, props.newTab);
  return (
    <Show when={destination()} fallback={props.children}>
      {(href) => {
        let anchor: HTMLAnchorElement | undefined;
        const declare = contextTarget(function destination() {
          return anchor?.href ? linkContext(anchor.href) : undefined;
        });
        return (
          <a
            {...tooltip(props.description)}
            ref={(node) => {
              anchor = node;
              declare(node);
            }}
            href={href()}
            class={props.class}
            target={props.newTab ? "_blank" : undefined}
            rel={props.newTab ? "noopener noreferrer" : undefined}
          >
            {props.children}
          </a>
        );
      }}
    </Show>
  );
}
