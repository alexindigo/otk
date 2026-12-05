// SPDX-License-Identifier: LGPL-3.0-only
/** Binary on/off state is distinct from choosing an item in a collection. */
type ToggleSemantics = { "aria-pressed"?: "true" | "false" };
export function toggle(
  input: { on?: boolean; attributesOnly: true },
): ToggleSemantics;
export function toggle(
  input: { on?: boolean; class?: string },
): ToggleSemantics & { class: string };
export function toggle(
  input: { on?: boolean; class?: string; attributesOnly?: true },
): ToggleSemantics & { class?: string } {
  const pressed = input.on === undefined
    ? undefined
    : input.on
    ? "true"
    : "false";
  if (input.attributesOnly) return { "aria-pressed": pressed };
  if (pressed === undefined) return { class: input.class ?? "" };
  return {
    class: [input.class, "otk-toggle", input.on ? "is-on" : ""].filter(Boolean)
      .join(" "),
    "aria-pressed": pressed,
  };
}

/** Current place in a path, not a choice within a collection. */
export function location(
  input: { current: boolean; value?: "page" | "true"; class?: string },
): {
  class: string;
  "aria-current"?: "page" | "true";
} {
  return {
    class: [input.class, input.current ? "is-current" : ""].filter(Boolean)
      .join(" "),
    "aria-current": input.current ? input.value ?? "page" : undefined,
  };
}

/** Selection is declared once; accessibility and visual state cannot diverge.
 * A keyboard candidate may coexist with committed selections (multi-choice).
 */
export function selection(input: {
  selected: boolean;
  kind: "selected" | "current" | "pressed" | "candidate";
  candidate?: boolean;
  /** Applied selections can use a different mark from the next action. */
  markSelected?: boolean;
  /** Keyboard/hover focus without committing the selected pointer. */
  highlighted?: boolean;
  /** A backend-applied value, rather than a stable user choice. */
  applied?: boolean;
  class?: string;
}): {
  class: string;
  "aria-selected"?: "true" | "false";
  "aria-current"?: "page";
  "aria-pressed"?: "true" | "false";
} {
  return {
    class: [
      input.class,
      "otk-selection-item",
      (input.selected && input.markSelected !== false) || input.candidate
        ? "is-selected"
        : "",
      input.highlighted ? "is-highlighted" : "",
      input.applied ? "is-applied" : "",
    ].filter(Boolean).join(" "),
    "aria-selected": input.kind === "selected"
      ? (input.selected ? "true" : "false")
      : undefined,
    "aria-current": input.kind === "current" && input.selected
      ? "page"
      : undefined,
    "aria-pressed": input.kind === "pressed"
      ? (input.selected ? "true" : "false")
      : undefined,
  };
}
import type { IndexEntry, IndexMetadata } from "@otk/protocol";
/** Session semantic states share one class binding across chrome and rows. */
export function sessionState(
  entry: (IndexMetadata & Partial<Pick<IndexEntry, "digest">>) | undefined,
): string {
  return [
    entry?.deleted ? "is-deleted" : "",
    entry?.digest?.state === "digesting" ? "is-digesting" : "",
  ].filter(Boolean).join(" ");
}
