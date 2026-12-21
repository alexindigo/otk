// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, onSettled } from "solid-js";

/** Shared terminal renderer slot, independent of PTY ownership. */
export default function TerminalMount(props: {
  id: string;
  label?: string;
  inert?: boolean;
  mount(element: HTMLElement): void | (() => void);
}) {
  const [element, setElement] = createSignal<HTMLDivElement>();
  onSettled(() => {
    const host = element();
    if (host) return props.mount(host);
  });
  return (
    <div
      class="otk-terminal-mount"
      data-terminal={props.id}
      aria-label={props.label}
      role={props.label ? "region" : undefined}
      inert={props.inert}
      ref={setElement}
    />
  );
}
