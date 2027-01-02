// SPDX-License-Identifier: LGPL-3.0-only
import "./StatusLight.css" with { type: "text" };
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { effectiveLampState } from "@otk/client";
import {
  LIGHT_STATES,
  lightDescription,
  type LightState,
  shouldBlinkLightTransition,
  showRunningRing,
} from "./status-light.ts";
import StateShape from "./StateShape.tsx";
const BLINK_DURATION_MS = 250;

/** Inputs only: a verdict change blinks once; initial mounting is silent. */
export default function StatusLight(props: {
  state: LightState;
  small?: boolean;
  running?: boolean;
  label?: string;
  dependencies?: number;
  unsentDrafts?: number;
  /** Explicit animation input for standalone consumers. Application callers
   * use published verdict transitions and do not supply this input. */
  event?: string | number;
}): import("solid-js").Element {
  const state = () => effectiveLampState(props.state, Boolean(props.running));
  const ring = () => showRunningRing(state(), props.running);
  const [blink, setBlink] = createSignal(false);
  const description = () =>
    props.label ??
      lightDescription(
        state(),
        props.dependencies,
        props.running,
        props.unsentDrafts,
      );
  let timer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => [props.event, state()] as const, (next, previous) => {
    if (!shouldBlinkLightTransition(previous, next)) return;
    clearTimeout(timer);
    setBlink(false);
    // A new identity replaces the old pulse, rather than accumulating animations.
    timer = setTimeout(() => {
      setBlink(true);
      timer = setTimeout(() => setBlink(false), BLINK_DURATION_MS);
    }, 0);
  });
  onCleanup(() => clearTimeout(timer));
  return (
    <span
      class="otk-status-light"
      style={{ "--lamp-blink-duration": `${BLINK_DURATION_MS}ms` }}
      data-state={state()}
      data-small={props.small || undefined}
      data-running={ring() ? "true" : undefined}
      data-blink={blink() || undefined}
      role="img"
      aria-label={description()}
      title={description()}
    >
      <Show when={ring()}>
        <span class="otk-lamp-orbit" aria-hidden="true" />
      </Show>
      <span class="otk-lamp-glow" aria-hidden="true" />
      <span class="otk-lamp-body" aria-hidden="true" />
      <StateShape
        class={state() === "dependencies"
          ? "otk-lamp-shape otk-lamp-dependency-shape"
          : "otk-lamp-shape"}
        kind={LIGHT_STATES[state()].shape}
      />
    </span>
  );
}
