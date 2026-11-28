// SPDX-License-Identifier: LGPL-3.0-only
import "./Toast.css" with { type: "text" };
import { type Element, onSettled } from "solid-js";
import Surface from "./Surface.tsx";
import { bindToastHold } from "../../features/notify/hold.ts";

export default function Toast(props: {
  id: string;
  kind: string;
  signal?: "error" | "info";
  onHold?(held: boolean): void;
  children: Element;
}): Element {
  let card!: HTMLElement;
  onSettled(() => bindToastHold(card, (held) => props.onHold?.(held)));
  return (
    <article
      class="otk-toast"
      ref={card}
      data-note={props.id}
      data-kind={props.kind}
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
