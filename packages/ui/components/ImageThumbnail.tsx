// SPDX-License-Identifier: LGPL-3.0-only
import { createEffect, type Element, Show } from "solid-js";
import type { ImageReadAttempt, ReadState } from "@otk/client";
import PaneState from "./PaneState.tsx";

/** One image and its read feedback, with optional caller-owned interaction chrome. */
export default function ImageThumbnail(props: {
  state: ReadState<ImageReadAttempt>;
  alt: string;
  width?: number;
  height?: number;
  loading?: "lazy" | "eager";
  draggable?: false;
  progress?: boolean;
  ref?(node: HTMLImageElement): void;
  onDemand(): void;
  onLoad(attempt: ImageReadAttempt): void;
  onError(attempt: ImageReadAttempt): void;
  frame?(image?: Element): Element;
}) {
  createEffect(() => props.onDemand, (start) => start());
  const failure = () => {
    const { state } = props;
    return state.tag === "failed" ? state.cause : undefined;
  };
  return (
    <>
      <Show when={failure()}>
        {(feedback) => <PaneState placement="flow" feedback={feedback()} />}
      </Show>
      <Show when={props.progress && props.state.tag === "loading"}>
        <PaneState
          placement="flow"
          feedback={{ kind: "pending", text: "Loading image..." }}
        />
      </Show>
      <Show when={props.state.value} keyed>
        {(attempt) => {
          const image = (
            <img
              ref={props.ref}
              crossorigin={attempt.credentialed ? "use-credentials" : undefined}
              src={attempt.src}
              alt={props.alt}
              width={props.width}
              height={props.height}
              loading={props.loading}
              decoding="async"
              draggable={props.draggable}
              onLoad={() => props.onLoad(attempt)}
              onError={() => props.onError(attempt)}
            />
          );
          return props.frame ? props.frame(image) : image;
        }}
      </Show>
      <Show
        when={props.state.tag === "loading" && !props.state.value &&
          props.frame}
      >
        {(frame) => frame()(undefined)}
      </Show>
    </>
  );
}
