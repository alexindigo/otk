// SPDX-License-Identifier: LGPL-3.0-only

/** Keep the painted help in the hit test until the click has a target. */
export function retainsHelpPointer(type: string, withinHelp: boolean): boolean {
  return withinHelp && (type === "pointerover" || type === "pointerdown");
}
