// SPDX-License-Identifier: LGPL-3.0-only

/** Keep the painted help in the hit test until the click has a target. */
export function retainsHelpPointer(type: string, withinHelp: boolean): boolean {
  return withinHelp && (type === "pointerover" || type === "pointerdown");
}

export const TRANSIENT_HELP = {
  closeOn: "anchor-leave",
  place: "clear-of-controls",
} as const;

export function closesOnAnchorLeave(
  policy: typeof TRANSIENT_HELP.closeOn | undefined,
  event: string,
  staysInAnchor: boolean,
): boolean {
  return policy === "anchor-leave" && !staysInAnchor &&
    (event === "pointerleave" || event === "focusout");
}
