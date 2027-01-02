// SPDX-License-Identifier: LGPL-3.0-only
import type { IndexEntry } from "@otk/protocol";
import { entityKey } from "@otk/protocol";
import {
  createEntityStateStore,
  dependencyLabel,
  effectiveLampState,
  ENTITY_LABELS,
  type EntityStateStore,
  lamp,
} from "@otk/client";
export const LIGHT_STATES = {
  blocked: { label: ENTITY_LABELS.blocked, shape: "cross" },
  working: { label: ENTITY_LABELS.working, shape: "half-disc" },
  finished: { label: ENTITY_LABELS.finished, shape: "check" },
  dependencies: { label: ENTITY_LABELS.dependencies, shape: "diamond" },
  none: { label: ENTITY_LABELS.none, shape: "circle" },
} as const;
export type LightState = keyof typeof LIGHT_STATES;
export type LightBlinkInput = readonly [
  event: string | number | undefined,
  state: LightState,
];
const absent = createEntityStateStore({ read: () => undefined });
/** Suppress the blink on initial mount or neutral ("none") staleness recovery,
 * while keeping explicit standalone event pulses and live verdict transitions. */
export function shouldBlinkLightTransition(
  previous: LightBlinkInput | undefined,
  next: LightBlinkInput,
): boolean {
  if (!previous) return false;
  const [prevEvent, prevState] = previous;
  const [nextEvent, nextState] = next;
  if (prevEvent !== nextEvent) return true;
  if (prevState === nextState) return false;
  return prevState !== "none" && nextState !== "none";
}
/** Non-green, non-neutral lamps render a spinning activity ring while work
 * runs underneath. Neutral ("none") with active work resolves to working
 * (green), never a grey marble with a spinning ring. */
export function showRunningRing(
  state: LightState,
  running?: boolean,
): boolean {
  const effective = effectiveLampState(state, Boolean(running));
  return Boolean(running) && effective !== "working";
}
export function lightDescription(
  state: LightState,
  dependencies = 0,
  running = false,
  unsentDrafts = 0,
): string {
  const effective = effectiveLampState(state, running);
  const base = effective === "dependencies"
    ? dependencyLabel(dependencies, unsentDrafts, true)
    : LIGHT_STATES[effective].label;
  return showRunningRing(effective, running) ? `${base}, work running` : base;
}
/** Lamps render the entity owner; metadata is never a fallback. */
export function sessionLight(
  entry: IndexEntry,
  entities: EntityStateStore = absent,
): LightState {
  return lamp(entities, entityKey("session", entry.id));
}
