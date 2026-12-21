// SPDX-License-Identifier: LGPL-3.0-only
import "./Surface.css" with { type: "text" };
import ScrollRegion from "../ScrollRegion.tsx";
import { type Element, Show } from "solid-js";

export type SurfaceScroll = "surface" | "content" | "none";

/** Body and footer share a region when the surface has a disclosure. */
export function SurfaceResponse(props: {
  scroll?: SurfaceScroll;
  bodyLabel?: string;
  actions?: Element;
  children: Element;
}): Element {
  return (
    <>
      <Show
        when={props.scroll === undefined || props.scroll === "surface"}
        fallback={
          <div
            class={["otk-surface-body", {
              "otk-surface-response": props.scroll === "content",
            }]}
            tabindex={props.bodyLabel ? 0 : undefined}
            aria-label={props.bodyLabel}
            role={props.bodyLabel ? "region" : undefined}
          >
            {props.children}
          </div>
        }
      >
        <ScrollRegion
          tabindex={props.bodyLabel ? 0 : undefined}
          aria-label={props.bodyLabel}
          role={props.bodyLabel ? "region" : undefined}
          frameClass="otk-surface-scroll"
          class="otk-surface-body"
        >
          {props.children}
        </ScrollRegion>
      </Show>
      <Show when={props.actions}>
        <footer class="otk-surface-actions">{props.actions}</footer>
      </Show>
    </>
  );
}

/** Boundary and flow owner for overlays and in-flow panels.
 * Chrome slots (title, titleAction, actions) never depend on the body's content.
 */
export default function Surface(
  props:
    & {
      density?: "menu" | "composer" | "panel";
      layout?: "fill" | "popover" | "dialog";
      fullHeight?: boolean;
      signal?: "error" | "warning" | "info";
      staticChildren?: boolean;
      scrollable?: boolean;
      scroll?: SurfaceScroll;
      ref?(face: HTMLDivElement): void;
      title?: Element;
      titleAction?: Element;
      description?: Element;
      actions?: Element;
    }
    & ({ children: Element; response?: never } | {
      response: () => Element;
      children?: never;
    }),
): Element {
  return (
    <div
      ref={props.ref}
      class={["otk-surface", {
        "otk-surface-menu": props.density === "menu",
        "otk-surface-composer": props.density === "composer",
        "otk-surface-panel": props.density === "panel",
        "is-fill": props.layout === "fill" || props.layout === "dialog",
        "is-dialog": props.layout === "dialog",
        "is-popover": props.layout === "popover",
        "is-full-height": props.fullHeight,
        "has-static-children": props.staticChildren,
        "is-content-scroll": props.scroll === "content",
      }]}
      data-signal={props.signal}
    >
      <Show when={props.title || props.titleAction}>
        <header class="otk-surface-title">
          {props.title}
          <Show when={props.titleAction}>
            {(action) => <div class="otk-surface-title-action">{action()}</div>}
          </Show>
        </header>
      </Show>
      <Show when={props.description}>
        {(description) => (
          <div class="otk-surface-description">{description()}</div>
        )}
      </Show>
      {props.response ? props.response() : (
        <SurfaceResponse
          scroll={props.scroll ??
            (props.scrollable === false ? "none" : undefined)}
          actions={props.actions}
        >
          {props.children}
        </SurfaceResponse>
      )}
    </div>
  );
}
