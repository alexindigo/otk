// SPDX-License-Identifier: LGPL-3.0-only
import "./Toast.css" with { type: "text" };
import { type Element, onSettled } from "solid-js";
import Surface from "./Surface.tsx";
import { bindToastHold } from "../../features/notify/hold.ts";

export default function Toast(props: {
  id: string;
  kind: string;
  lifetime: "timed" | "sticky";
  signal?: "error" | "warning" | "info";
  anchorName?: string;
  systemLabel?: string;
  vacant?: boolean;
  onHold?(held: boolean): void;
  children: Element;
}): Element {
  let card!: HTMLElement;
  onSettled(() => bindToastHold(card, (held) => props.onHold?.(held)));
  return (
    <article
      class={props.vacant ? "otk-toast-gap" : "otk-toast"}
      inert={props.vacant}
      aria-hidden={props.vacant ? "true" : undefined}
      aria-labelledby={props.vacant ? undefined : props.systemLabel}
      style={{ "anchor-name": props.anchorName }}
      ref={card}
      data-note={props.vacant ? undefined : props.id}
      data-variant={props.systemLabel ? "system" : undefined}
      data-kind={props.vacant ? undefined : props.kind}
      data-lifetime={props.vacant ? undefined : props.lifetime}
    >
      <Surface
        layout="fill"
        staticChildren
        signal={props.signal}
      >
        {props.children}
      </Surface>
    </article>
  );
}
