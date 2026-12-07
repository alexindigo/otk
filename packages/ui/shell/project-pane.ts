// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectSelection } from "@otk/client";
import { type Element, Show } from "solid-js";

/** Give the main project pane a checkout-bound lifetime. */
export function ProjectPaneScope(props: {
  when: ProjectSelection | undefined;
  fallback?: Element;
  children: (project: ProjectSelection) => Element;
}): Element {
  return Show({
    keyed: true,
    get when() {
      return props.when;
    },
    get fallback() {
      return props.fallback;
    },
    children: props.children,
  });
}
